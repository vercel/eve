// @linux-only: stranded-session recovery on Workflow
import { describe, expect, it, vi } from "vitest";

import { createChannelAddress } from "#channel/channel-address.js";
import { ScheduleDispatcher } from "#channel/schedule.js";
import { createSession } from "#channel/session.js";
import { handleConnectionCallbackRequest } from "#execution/connections/callback-route.js";
import { SessionStrandedError } from "#channel/session-stranded-error.js";
import { createSessionStreamResponse } from "#eve-channel/request.js";
import type { Runtime } from "#channel/types.js";
import {
  EVE_SESSION_ATTRIBUTE,
  EVE_TYPE_ATTRIBUTE,
  EVE_VERSION_ATTRIBUTE,
} from "#execution/eve-workflow-attributes.js";
import { workflowEntry } from "#execution/session/entry.js";
import { signalSessionTimeoutStep } from "#execution/session/timeout-steps.js";
import {
  sessionCommandHookToken,
  sessionInboxHookToken,
} from "#execution/session-inbox/address.js";
import { readSessionEventStream, streamSessionEvents } from "#execution/session-event-stream.js";
import type { SessionEvent } from "#protocol/session-event.js";
import { encodeLine } from "#protocol/session-events/envelope.js";
import { emptySessionView, foldReceivedEvent } from "#protocol/session-projection/fold.js";
import { createWorkflowRuntime } from "#execution/workflow-runtime.js";
import { resolveInstalledPackageInfo } from "#internal/application/package.js";
import { createTestRuntime } from "#internal/testing/app-harness.js";
import { buildSerializedContext, handoffFollowUp } from "#internal/testing/entry-test-helpers.js";
import { captureTurnEvents } from "#internal/testing/events.js";
import { captureLogRecords } from "#internal/testing/log-records.js";
import {
  parkedAnchorWorkflow,
  sessionCommandInboxWorkflow,
} from "#internal/testing/session-inbox-workflow.js";
import { waitForParkedTurnStep } from "#internal/testing/session-test-helpers.js";
import {
  startSessionOwner,
  waitForHook,
  waitForHookOwner,
} from "#internal/testing/workflow-test-helpers.js";
import { currentTestWorld } from "#internal/testing/workflow-test-world.js";
import { getRun, getWorld, start } from "#internal/workflow/runtime.js";
import { type SessionPredecessor } from "#protocol/session-events/families/session.js";
import { transcriptOf, type TranscriptData } from "#client/transcript.js";
import { defaultEvents as defaultSlackEvents } from "#public/channels/slack/defaults.js";
import { defineChannel, POST } from "#public/definitions/channel.js";
import { sessions } from "#public/server/index.js";
import { defineDynamic, defineInstructions } from "#public/definitions/instructions.js";
import { createBundledRuntimeCompiledArtifactsSource } from "#runtime/compiled-artifacts-source.js";

const PREVIOUS_EVE_VERSION = "0.0.1";

type ParkedRun = Awaited<ReturnType<typeof start>>;

async function parkStrandedOwner(
  continuationToken: string,
  attributes: Readonly<Record<string, string>> = {},
): Promise<ParkedRun> {
  const run = await start(sessionCommandInboxWorkflow, [{ token: continuationToken }], {
    allowReservedAttributes: true,
    attributes: { ...attributes, [EVE_VERSION_ATTRIBUTE]: PREVIOUS_EVE_VERSION },
  });
  await waitForHook(run, { token: sessionInboxHookToken(continuationToken) });
  return run;
}

async function parkStrandedSuccessor(continuationToken: string) {
  const anchor = await start(parkedAnchorWorkflow, [{ token: `${continuationToken}:anchor` }]);
  await waitForHook(anchor, { token: `${continuationToken}:anchor` });
  const owner = await start(
    sessionCommandInboxWorkflow,
    [{ sessionId: anchor.runId, token: continuationToken }],
    {
      allowReservedAttributes: true,
      attributes: {
        [EVE_SESSION_ATTRIBUTE]: anchor.runId,
        [EVE_VERSION_ATTRIBUTE]: PREVIOUS_EVE_VERSION,
      },
    },
  );
  await waitForHook(owner, { token: sessionInboxHookToken(continuationToken) });
  return { anchor, owner };
}

async function deleteOwnerDeployment(
  runId: string,
  reason = "Deployment not found.",
): Promise<() => void> {
  const world = await getWorld();
  const original = world.getEncryptionKeyForRun;
  const getKey = async (run: string | { readonly runId: string }, context?: object) => {
    if ((typeof run === "string" ? run : run.runId) === runId) {
      const error = new Error(
        `Failed to fetch run key for ${runId} (deployment dpl_deleted): HTTP 404 Not Found — {"error":{"code":"not_found","message":"${reason}"}}`,
      );
      error.name = "RunKeyFetchError";
      throw Object.assign(error, { status: 404 });
    }
    return await (
      original as ((...args: unknown[]) => Promise<Uint8Array | undefined>) | undefined
    )?.call(world, run, context);
  };
  world.getEncryptionKeyForRun = getKey as NonNullable<typeof original>;
  return () => {
    if (original === undefined) delete world.getEncryptionKeyForRun;
    else world.getEncryptionKeyForRun = original;
  };
}

async function listEventIds(runId: string): Promise<string[]> {
  const world = await getWorld();
  const events = await world.events.list({ runId, pagination: { limit: 1000 } });
  return events.data.map((event) => event.eventId);
}

async function cancelIfActive(...runs: readonly ParkedRun[]): Promise<void> {
  for (const run of runs) {
    const status = await run.status;
    if (status === "pending" || status === "running") await run.cancel();
  }
}

async function waitForReceivedMessages(sessionId: string, expected: readonly string[]) {
  const reader = readSessionEventStream(sessionId).getReader();
  const pending = new Set(expected);
  try {
    while (pending.size > 0) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value.type === "delivery.consumed") {
        const text = value.data.parts.flatMap((part) => (part.kind === "text" ? [part.text] : []));
        for (const message of pending) {
          if (text.some((part) => part.includes(message))) pending.delete(message);
        }
      }
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  return [...pending];
}

async function readSessionStarted(sessionId: string) {
  const reader = readSessionEventStream(sessionId).getReader();
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) throw new Error(`Session "${sessionId}" ended before it started.`);
      if (value.type === "session.started") return value;
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
}

async function recordHistory(
  sessionId: string,
  events: readonly Record<string, unknown>[],
): Promise<void> {
  const writer = getRun(sessionId).getWritable<Uint8Array>().getWriter();
  try {
    for (const [index, event] of events.entries()) {
      const meta = { at: "2026-10-01T00:00:00.000Z", id: `evt_${String(index)}` };
      await writer.write(new TextEncoder().encode(`${JSON.stringify({ ...event, meta })}\n`));
    }
  } finally {
    writer.releaseLock();
  }
}

const TURN = { sequence: 0, turnId: "turn_0" };

const OFFSITE_HISTORY: readonly Record<string, unknown>[] = [
  { data: {}, type: "session.started" },
  {
    data: { ...TURN, message: "Alice asks for help planning the offsite." },
    type: "message.received",
  },
  {
    data: {
      ...TURN,
      finishReason: "stop",
      message: "Here is a draft agenda for the offsite.",
      stepIndex: 0,
    },
    type: "message.completed",
  },
];

async function waitForAliasOwner(runtime: Runtime, continuationToken: string): Promise<string> {
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    const owner = await runtime.resolveContinuation(continuationToken);
    if (owner !== undefined) return owner.sessionId;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`No session claimed "${continuationToken}".`);
}

function channelRuntime(): Runtime & { readonly createSession: ReturnType<typeof vi.fn> } {
  const runtime = createWorkflowRuntime({
    compiledArtifactsSource: createBundledRuntimeCompiledArtifactsSource(),
  });
  return { ...runtime, createSession: vi.fn(runtime.createSession) };
}

function httpAddress(runtime: Runtime, continuationToken: string) {
  return createChannelAddress({
    adapter: { kind: "http" },
    channelName: "http",
    continuationToken,
    runtime,
  });
}

async function resetSession(runtime: Runtime, sessionId: string | undefined): Promise<void> {
  if (sessionId === undefined) return;
  await runtime.dispatchSession({
    command: { deliveryId: "reset-delivery", kind: "reset" },
    sessionId,
  });
  await vi.waitFor(async () => {
    expect(["completed", "cancelled", "failed"]).toContain(await getRun(sessionId).status);
  });
}

describe("stranded sessions", () => {
  it("ends a stranded session on a channel delivery and starts a fresh one", async () => {
    const test = await createTestRuntime({ agent: { name: "stranded-session-alias" } });
    await test.run(async () => {
      const logs = captureLogRecords();
      const continuationToken = "http:stranded-session-alias";
      const { anchor, owner } = await parkStrandedSuccessor(continuationToken);
      const runtime = channelRuntime();
      let freshSessionId: string | undefined;
      const reader = readSessionEventStream(anchor.runId).getReader();
      try {
        const waiting = reader.read();
        const fresh = await httpAddress(runtime, "stranded-session-alias").send(
          "Alice asks for the weekly summary after the upgrade.",
          { auth: null },
        );
        freshSessionId = fresh.sessionId;

        await expect(waiting).resolves.toMatchObject({
          done: false,
          value: { type: "session.started" },
        });
        await expect(reader.read()).resolves.toMatchObject({
          done: false,
          value: {
            type: "session.ended",
            data: {
              cause: { policy: "stranded-message" },
              error: { code: "session_stranded", message: "This session is no longer available." },
              outcome: "failed",
            },
          },
        });
        await expect(reader.read()).resolves.toMatchObject({ done: true });
        expect(fresh.sessionId).not.toBe(anchor.runId);
        expect(runtime.createSession).not.toHaveBeenCalled();
        await expect(owner.status).resolves.toBe("cancelled");
        await expect(anchor.status).resolves.toBe("cancelled");
        await waitForHook(
          { runId: fresh.sessionId },
          { token: sessionInboxHookToken(continuationToken) },
        );
        await expect(runtime.resolveContinuation(continuationToken)).resolves.toEqual({
          sessionId: fresh.sessionId,
        });
        await expect(
          waitForReceivedMessages(fresh.sessionId, ["Alice asks for the weekly summary"]),
        ).resolves.toEqual([]);
        const started = await readSessionStarted(fresh.sessionId);
        expect(started.data.predecessor).toEqual({ sessionId: anchor.runId });
        const callback = await handleConnectionCallbackRequest(
          new Request("https://eve.test/callback?code=late"),
          {
            params: {
              attemptId: "old-attempt",
              name: "linear",
              token: sessionInboxHookToken(sessionCommandHookToken(anchor.runId)),
            },
            requestIp: null,
            waitUntil() {},
          },
        );
        expect(callback.status).toBe(404);
        await expect(runtime.resolveContinuation(continuationToken)).resolves.toEqual({
          sessionId: fresh.sessionId,
        });

        const resets = logs.records.filter((record) => record.message === "Reset stranded session");
        expect(resets).toEqual([
          expect.objectContaining({
            fields: {
              currentEveVersion: resolveInstalledPackageInfo().version,
              previousEveVersion: PREVIOUS_EVE_VERSION,
              previousSessionId: anchor.runId,
              trigger: "message",
            },
            level: "warn",
          }),
        ]);
      } finally {
        await reader.cancel().catch(() => {});
        reader.releaseLock();
        await cancelIfActive(owner, anchor);
        await resetSession(runtime, freshSessionId);
      }
    });
  });

  it("ends a stranded session on a context-only channel delivery", async () => {
    const test = await createTestRuntime({ agent: { name: "stranded-session-context" } });
    await test.run(async () => {
      const continuationToken = "http:stranded-session-context";
      const stranded = await parkStrandedOwner(continuationToken);
      const runtime = channelRuntime();
      let freshSessionId: string | undefined;
      try {
        const fresh = await httpAddress(runtime, "stranded-session-context").deliver(
          { context: ["Alice moved the standup to Thursday."] },
          { auth: null },
        );
        freshSessionId = fresh.sessionId;

        expect(fresh.sessionId).not.toBe(stranded.runId);
        await expect(stranded.status).resolves.toBe("cancelled");
        await expect(waitForAliasOwner(runtime, continuationToken)).resolves.toBe(fresh.sessionId);
      } finally {
        await cancelIfActive(stranded);
        await resetSession(runtime, freshSessionId);
      }
    });
  });

  it("starts one fresh session for concurrent deliveries to a stranded session", async () => {
    const test = await createTestRuntime({ agent: { name: "stranded-session-concurrent" } });
    await test.run(async () => {
      const continuationToken = "http:stranded-session-concurrent";
      const stranded = await parkStrandedOwner(continuationToken);
      const runtime = channelRuntime();
      const address = httpAddress(runtime, "stranded-session-concurrent");
      let freshSessionId: string | undefined;
      try {
        const candidates = await Promise.all([
          address.send("Alice shares the release notes.", { auth: null }),
          address.send("Bob shares the rollout plan.", { auth: null }),
        ]);
        freshSessionId = await waitForAliasOwner(runtime, continuationToken);

        expect(candidates.map((session) => session.sessionId)).toContain(freshSessionId);
        expect(freshSessionId).not.toBe(stranded.runId);
        await expect(stranded.status).resolves.toBe("cancelled");
        await expect(
          waitForReceivedMessages(freshSessionId!, [
            "Alice shares the release notes.",
            "Bob shares the rollout plan.",
          ]),
        ).resolves.toEqual([]);
      } finally {
        await cancelIfActive(stranded);
        await resetSession(runtime, freshSessionId);
      }
    });
  });

  it("refuses a send by session id without writing to the stranded run", async () => {
    const test = await createTestRuntime({ agent: { name: "stranded-session-by-id" } });
    await test.run(async () => {
      const stranded = await parkStrandedOwner("http:stranded-session-by-id");
      const runtime = channelRuntime();
      try {
        const eventsBefore = await listEventIds(stranded.runId);

        const refusal = await createSession(stranded.runId, runtime)
          .send("Alice follows up after the upgrade.", { auth: null })
          .catch((error: unknown) => error);

        expect(refusal).toBeInstanceOf(SessionStrandedError);
        expect(refusal).toMatchObject({ owner: { eveVersion: PREVIOUS_EVE_VERSION } });
        expect((refusal as Error).message).not.toContain(stranded.runId);
        const response = await createSessionStreamResponse(
          new Request(`https://eve.test/eve/v1/session/${stranded.runId}/stream`),
          createSession(stranded.runId, runtime),
        );
        expect(response.status).toBe(409);
        await expect(response.json()).resolves.toMatchObject({ code: "session_stranded" });
        const history = await createSessionStreamResponse(
          new Request(`https://eve.test/eve/v1/session/${stranded.runId}/stream?follow=false`),
          createSession(stranded.runId, runtime),
        );
        expect(history.status).toBe(200);
        expect(history.headers.get("x-eve-stream-tail-index")).not.toBeNull();
        await expect(history.text()).resolves.toBeTypeOf("string");
        expect(runtime.createSession).not.toHaveBeenCalled();
        await expect(stranded.status).resolves.toBe("running");
        await expect(listEventIds(stranded.runId)).resolves.toEqual(eventsBefore);
      } finally {
        await cancelIfActive(stranded);
      }
    });
  });

  it("ends a stranded session on an explicit reset and refuses to clear it", async () => {
    const test = await createTestRuntime({ agent: { name: "stranded-session-reset" } });
    await test.run(async () => {
      const continuationToken = "http:stranded-session-reset";
      const stranded = await parkStrandedOwner(continuationToken);
      const runtime = channelRuntime();
      try {
        await expect(
          runtime.dispatchSession({
            command: { deliveryId: "clear-delivery", kind: "clear" },
            sessionId: stranded.runId,
          }),
        ).rejects.toBeInstanceOf(SessionStrandedError);
        await expect(stranded.status).resolves.toBe("running");

        const reader = readSessionEventStream(stranded.runId).getReader();
        const started = reader.read();
        await expect(
          runtime.dispatchSession({
            command: { deliveryId: "reset-delivery", kind: "reset" },
            sessionId: stranded.runId,
          }),
        ).resolves.toEqual({ previousSessionId: stranded.runId, status: "reset" });
        await expect(started).resolves.toMatchObject({ value: { type: "session.started" } });
        await expect(reader.read()).resolves.toMatchObject({
          value: {
            type: "delivery.admitted",
            data: { deliveryId: "reset-delivery", source: { control: "reset" } },
          },
        });
        await expect(reader.read()).resolves.toMatchObject({
          value: {
            type: "delivery.settled",
            data: { deliveryId: "reset-delivery", outcome: "applied" },
          },
        });
        await expect(reader.read()).resolves.toMatchObject({
          value: {
            type: "session.ended",
            data: { cause: { deliveryId: "reset-delivery" } },
          },
        });
        await reader.cancel();
        await expect(stranded.status).resolves.toBe("cancelled");
        await expect(runtime.resolveContinuation(continuationToken)).resolves.toBeUndefined();
      } finally {
        await cancelIfActive(stranded);
      }
    });
  });

  it("retires a stranded session and starts a fresh one when the history read times out", async () => {
    const test = await createTestRuntime({ agent: { name: "stranded-session-stalled-read" } });
    await test.run(async () => {
      const logs = captureLogRecords();
      const continuationToken = "http:stranded-session-stalled-read";
      const stranded = await parkStrandedOwner(continuationToken);
      const runtime = channelRuntime();
      const world = await getWorld();
      const getInfo = world.streams.getInfo.bind(world.streams);
      let stalled!: () => void;
      const reached = new Promise<void>((resolve) => (stalled = resolve));
      const stall = vi.spyOn(world.streams, "getInfo").mockImplementation((runId, name) => {
        if (runId !== stranded.runId) return getInfo(runId, name);
        stalled();
        return new Promise(() => {});
      });
      let freshSessionId: string | undefined;
      vi.useFakeTimers({ shouldAdvanceTime: true, toFake: ["setTimeout", "clearTimeout"] });
      try {
        const delivery = httpAddress(runtime, "stranded-session-stalled-read").send(
          "Alice follows up after the upgrade.",
          { auth: null },
        );
        delivery.catch(() => {});
        await reached;
        await vi.advanceTimersByTimeAsync(30_000);
        vi.useRealTimers();
        const fresh = await delivery;
        freshSessionId = fresh.sessionId;
        stall.mockRestore();

        expect(fresh.sessionId).not.toBe(stranded.runId);
        await expect(stranded.status).resolves.toBe("cancelled");
        await waitForHook(
          { runId: fresh.sessionId },
          { token: sessionInboxHookToken(continuationToken) },
        );
        await expect(runtime.resolveContinuation(continuationToken)).resolves.toEqual({
          sessionId: fresh.sessionId,
        });
        await expect(
          waitForReceivedMessages(fresh.sessionId, ["Alice follows up after the upgrade."]),
        ).resolves.toEqual([]);
        const types: string[] = [];
        for await (const event of streamSessionEvents(stranded.runId, { follow: false })) {
          types.push(event.type);
        }
        expect(types).not.toContain("session.ended");
        expect(logs.records).toContainEqual(
          expect.objectContaining({
            fields: { sessionId: stranded.runId },
            level: "warn",
            message: "Timed out reading the stranded session history",
          }),
        );
        expect(logs.records).toContainEqual(
          expect.objectContaining({
            fields: expect.objectContaining({
              previousSessionId: stranded.runId,
              trigger: "message",
            }),
            level: "warn",
            message: "Reset stranded session",
          }),
        );
      } finally {
        vi.useRealTimers();
        stall.mockRestore();
        await cancelIfActive(stranded);
        await resetSession(runtime, freshSessionId);
      }
    });
  });

  it("closes the turn and interaction a reset leaves open before the session ends", async () => {
    const test = await createTestRuntime({ agent: { name: "stranded-session-cascade" } });
    await test.run(async () => {
      const stranded = await parkStrandedOwner("http:stranded-session-cascade");
      const runtime = channelRuntime();
      try {
        const waiting: SessionEvent[] = [
          { data: { deliveryId: "d0" }, type: "delivery.admitted" },
          {
            data: { cause: { deliveryId: "d0" }, follows: null, turnId: "turn_0" },
            scope: { turnId: "turn_0" },
            type: "turn.started",
          },
          {
            data: {
              interactionId: "question-1",
              request: { kind: "question", prompt: "Which room should Alice book?" },
              subject: { turnId: "turn_0" },
            },
            scope: { turnId: "turn_0" },
            type: "interaction.opened",
          },
        ];
        const writer = getRun(stranded.runId).getWritable<Uint8Array>().getWriter();
        await writer.write(
          new TextEncoder().encode(encodeLine({ at: "2026-10-01T00:00:00.000Z", facts: waiting })),
        );
        writer.releaseLock();

        await resetSession(runtime, stranded.runId);

        const view = emptySessionView();
        const types: string[] = [];
        for await (const event of streamSessionEvents(stranded.runId, { follow: false })) {
          foldReceivedEvent(view, event);
          types.push(event.type);
        }
        expect(types.at(-1)).toBe("session.ended");
        expect(view.session.status).toBe("ended");
        expect(view.turns.turn_0).toMatchObject({ outcome: "cancelled", status: "settled" });
        expect(view.interactions["question-1"]?.status).not.toBe("open");
      } finally {
        await cancelIfActive(stranded);
      }
    });
  });

  it("refuses create() at a stranded address until it is reset", async () => {
    const test = await createTestRuntime({ agent: { name: "stranded-session-create" } });
    await test.run(async () => {
      const continuationToken = "stranded-session-create";
      const stranded = await parkStrandedOwner(`http:${continuationToken}`);
      const runtime = channelRuntime();
      const address = httpAddress(runtime, continuationToken);
      const history = [{ role: "user" as const, text: "Alice asks for the venue list." }];
      let createdSessionId: string | undefined;
      try {
        await expect(address.create({ auth: null, history })).rejects.toThrow(
          "Call end() on the address, then create() again",
        );
        expect(runtime.createSession).not.toHaveBeenCalled();
        await expect(stranded.status).resolves.toBe("running");

        await address.end();
        const result = await address.create({ auth: null, history });
        createdSessionId = result.session.id;
        expect(result.created).toBe(true);
      } finally {
        await resetSession(runtime, createdSessionId);
        await cancelIfActive(stranded);
      }
    });
  });

  it("keeps a stranded session when a channel delivery also carries input responses", async () => {
    const test = await createTestRuntime({ agent: { name: "stranded-session-responses" } });
    await test.run(async () => {
      const continuationToken = "http:stranded-session-responses";
      const stranded = await parkStrandedOwner(continuationToken);
      const runtime = channelRuntime();
      try {
        const refusal = await httpAddress(runtime, "stranded-session-responses")
          .deliver(
            {
              answers: [{ optionId: "approve", interactionId: "request_1" }],
              message: "Alice approves the deploy and adds a note.",
            },
            { auth: null },
          )
          .catch((error: unknown) => error);

        expect(refusal).toBeInstanceOf(SessionStrandedError);
        expect((refusal as Error).message).toContain("pending requests can no longer be answered");
        expect(runtime.createSession).not.toHaveBeenCalled();
        await expect(stranded.status).resolves.toBe("running");
      } finally {
        await cancelIfActive(stranded);
      }
    });
  });

  it("delivers to a session owned by the running eve version", async () => {
    const test = await createTestRuntime({ agent: { name: "stranded-session-runnable" } });
    await test.run(async () => {
      const continuationToken = "http:stranded-session-runnable";
      const owner = await startSessionOwner(sessionCommandInboxWorkflow, [
        { token: continuationToken },
      ]);
      await waitForHook(owner, { token: sessionInboxHookToken(continuationToken) });
      const runtime = channelRuntime();
      try {
        const session = await httpAddress(runtime, "stranded-session-runnable").send(
          "Bob checks in on the deploy.",
          { auth: null },
        );

        expect(session.sessionId).toBe(owner.runId);
        expect(runtime.createSession).not.toHaveBeenCalled();
        await expect(owner.status).resolves.toBe("running");
      } finally {
        await cancelIfActive(owner);
      }
    });
  });

  it("replaces a session whose deployment was deleted on a channel delivery", async () => {
    const test = await createTestRuntime({ agent: { name: "stranded-session-deleted" } });
    await test.run(async () => {
      const continuationToken = "http:stranded-session-deleted";
      const owner = await start(sessionCommandInboxWorkflow, [{ token: continuationToken }], {
        allowReservedAttributes: true,
        attributes: {
          [EVE_TYPE_ATTRIBUTE]: "session",
          [EVE_VERSION_ATTRIBUTE]: resolveInstalledPackageInfo().version,
        },
      });
      await waitForHook(owner, { token: sessionInboxHookToken(continuationToken) });
      const restoreWorld = await deleteOwnerDeployment(owner.runId);
      const runtime = channelRuntime();
      let freshSessionId: string | undefined;
      try {
        await expect(runtime.resolveContinuation(continuationToken)).resolves.toEqual({
          sessionId: owner.runId,
        });
        await expect(
          runtime.resolveContinuation(continuationToken, { runnable: true }),
        ).rejects.toBeInstanceOf(SessionStrandedError);

        const fresh = await httpAddress(runtime, "stranded-session-deleted").send(
          "Alice asks for the deploy checklist again.",
          { auth: null },
        );
        freshSessionId = fresh.sessionId;

        expect(fresh.sessionId).not.toBe(owner.runId);
        expect(runtime.createSession).not.toHaveBeenCalled();
        await expect(owner.status).resolves.toBe("cancelled");
        await expect(
          waitForReceivedMessages(fresh.sessionId, ["Alice asks for the deploy checklist again."]),
        ).resolves.toEqual([]);
        await expect(readSessionStarted(fresh.sessionId)).resolves.toMatchObject({
          data: { predecessor: { sessionId: owner.runId } },
        });
      } finally {
        restoreWorld();
        await cancelIfActive(owner);
        await resetSession(runtime, freshSessionId);
      }
    });
  });

  it("ends a retired session when its session timeout elapses", async () => {
    const test = await createTestRuntime({ agent: { name: "stranded-session-timeout" } });
    await test.run(async () => {
      const logs = captureLogRecords();
      const continuationToken = "http:stranded-session-timeout";
      const stranded = await parkStrandedOwner(continuationToken);
      const runtime = channelRuntime();
      try {
        await signalSessionTimeoutStep({
          ownerRunId: stranded.runId,
          token: sessionCommandHookToken(stranded.runId),
        });

        await expect(stranded.status).resolves.toBe("cancelled");
        await expect(runtime.resolveContinuation(continuationToken)).resolves.toBeUndefined();
        expect(runtime.createSession).not.toHaveBeenCalled();
        expect(logs.records).toContainEqual(
          expect.objectContaining({
            fields: expect.objectContaining({ trigger: "timeout" }),
            message: "Reset stranded session",
          }),
        );
      } finally {
        await cancelIfActive(stranded);
      }
    });
  });

  it("lets a session.started instruction read the replaced conversation", async () => {
    const { reads, test } = await transcriptReadingRuntime("stranded-session-transcript");
    await test.run(async () => {
      const stranded = await parkStrandedOwner("http:stranded-session-transcript");
      await recordHistory(stranded.runId, OFFSITE_HISTORY);
      const runtime = channelRuntime();
      let freshSessionId: string | undefined;
      try {
        const fresh = await httpAddress(runtime, "stranded-session-transcript").send(
          "Alice asks to move the offsite to Friday.",
          { auth: null },
        );
        freshSessionId = fresh.sessionId;

        await expect(reads.wait()).resolves.toEqual([
          {
            messages: [
              { role: "user", text: "Alice asks for help planning the offsite." },
              { role: "assistant", text: "Here is a draft agenda for the offsite." },
            ],
            predecessor: { sessionId: stranded.runId },
          },
        ]);
      } finally {
        await cancelIfActive(stranded);
        await resetSession(runtime, freshSessionId);
      }
    });
  });

  it("ends a session whose owner deployment was deleted via sessions.end()", async () => {
    const test = await createTestRuntime({ agent: { name: "server-end-deleted-owner" } });
    await test.run(async () => {
      const logs = captureLogRecords();
      const continuationToken = "http:server-end-deleted-owner";
      const owner = await start(sessionCommandInboxWorkflow, [{ token: continuationToken }], {
        allowReservedAttributes: true,
        attributes: {
          [EVE_TYPE_ATTRIBUTE]: "session",
          [EVE_VERSION_ATTRIBUTE]: resolveInstalledPackageInfo().version,
        },
      });
      await waitForHook(owner, { token: sessionInboxHookToken(continuationToken) });
      const restoreWorld = await deleteOwnerDeployment(owner.runId);
      const runtime = channelRuntime();
      try {
        const delivery = await sessions.end(owner.runId, { reason: "retire stranded owner" });

        expect(delivery.sessionId).toBe(owner.runId);
        await expect(owner.status).resolves.toBe("cancelled");
        await expect(runtime.resolveContinuation(continuationToken)).resolves.toBeUndefined();
        expect(logs.records).toContainEqual(
          expect.objectContaining({
            fields: expect.objectContaining({ previousSessionId: owner.runId, trigger: "reset" }),
            message: "Reset stranded session",
          }),
        );
        await expect(delivery.result()).rejects.toThrow(
          "The stream ended before the accepted delivery settled.",
        );
      } finally {
        restoreWorld();
        await cancelIfActive(owner);
      }
    });
  });

  it("lets a schedule handler retire an idle session with sessions.end() without Slack posting a notice", async () => {
    const endedOutcomes: string[] = [];
    const postedNotices: string[] = [];
    const slackChannel = defineChannel({
      events: {
        async "session.ended"(event, ctx) {
          endedOutcomes.push(event.data.outcome);
          await defaultSlackEvents["session.ended"]?.(event, {
            ...ctx,
            channel: {
              thread: {
                post: async (text: string) => {
                  postedNotices.push(text);
                },
              },
            } as never,
          });
        },
      },
      routes: [POST("/slack", async () => new Response("ok"))],
    });
    const test = await createTestRuntime({
      agent: { name: "schedule-server-end" },
      modules: [
        {
          logicalPath: "channels/slack-end-observer.ts",
          loadNamespace: async () => ({ default: slackChannel }),
        },
      ],
    });
    await test.run(async () => {
      const anchor = await startSessionOwner(workflowEntry, [
        {
          kind: "initial",
          ownerDeploymentId: "dpl_a",
          sessionTimeoutMs: false,
          input: { message: "Alice asks for the quarterly checklist." },
          serializedContext: buildSerializedContext({
            acceptedDeploymentId: "dpl_a",
            channelKind: "channel:slack-end-observer",
            continuationToken: "http:schedule-server-end",
          }),
        },
      ]);
      const stream = captureTurnEvents(anchor);
      const runtime = channelRuntime();
      let endDeliveryId: string | undefined;
      try {
        await stream.nextTurn();
        await waitForParkedTurnStep(anchor.runId);

        const dispatcher = new ScheduleDispatcher({ channels: [], runtime });
        await dispatcher.trigger({
          scheduleId: "retire-idle",
          async run({ appAuth }) {
            const delivery = await sessions.end(anchor.runId, {
              auth: appAuth,
              reason: "scheduled cleanup",
            });
            endDeliveryId = delivery.deliveryId;
          },
        });

        await vi.waitFor(async () => {
          expect(await getRun(anchor.runId).status).toBe("completed");
        });
        const events: SessionEvent[] = [];
        for await (const event of sessions.attach(anchor.runId).stream({ follow: false })) {
          events.push(event);
        }
        const ended = events.find((event) => event.type === "session.ended");
        expect(ended).toMatchObject({
          type: "session.ended",
          data: {
            cause: { deliveryId: endDeliveryId },
            outcome: "completed",
          },
        });
        expect(endedOutcomes).toEqual(["completed"]);
        expect(postedNotices).toEqual([]);
      } finally {
        stream.dispose();
        await cancelIfActive(anchor);
      }
    });
  });

  it("retires a handed-off session whose anchor deployment was deleted via sessions.end()", async () => {
    const channelEndedCalls: string[] = [];
    const test = await createTestRuntime({
      agent: { name: "deleted-anchor-end" },
      modules: [
        {
          logicalPath: "channels/deleted-anchor-end.ts",
          loadNamespace: async () => ({
            default: defineChannel({
              events: {
                async "session.ended"({ data }) {
                  channelEndedCalls.push(data.outcome);
                },
              },
              routes: [POST("/deleted-anchor-end", async () => new Response("ok"))],
            }),
          }),
        },
      ],
    });
    await test.run(async () => {
      const continuationToken = "http:deleted-anchor-end";
      const runtime = channelRuntime();
      const { anchor, owner, dispose } = await startHandedOffSession({
        channelKind: "channel:deleted-anchor-end",
        continuationToken,
        runtime,
      });
      const restoreWorld = await deleteOwnerDeployment(anchor.runId);
      let freshSessionId: string | undefined;
      try {
        const delivery = await sessions.end(anchor.runId, { reason: "retire deleted anchor" });
        expect(delivery.sessionId).toBe(anchor.runId);

        await vi.waitFor(
          async () => {
            expect(await getRun(owner.runId).status).toBe("completed");
            expect(await getRun(anchor.runId).status).toBe("cancelled");
          },
          { timeout: 15_000 },
        );
        expect(channelEndedCalls).toEqual([]);
        await expect(runtime.resolveContinuation(continuationToken)).resolves.toBeUndefined();

        const fresh = await httpAddress(runtime, "deleted-anchor-end").send(
          "Alice opens a fresh conversation after retirement.",
          { auth: null },
        );
        freshSessionId = fresh.sessionId;
        expect(fresh.sessionId).not.toBe(anchor.runId);
        expect(fresh.sessionId).not.toBe(owner.runId);
        await expect(
          waitForReceivedMessages(fresh.sessionId, [
            "Alice opens a fresh conversation after retirement.",
          ]),
        ).resolves.toEqual([]);
      } finally {
        restoreWorld();
        dispose();
        await cancelIfActive(owner, anchor);
        await resetSession(runtime, freshSessionId);
      }
    });
  });

  it("retires a handed-off session whose anchor deployment was deleted when its session timeout elapses", async () => {
    const channelEndedCalls: string[] = [];
    const test = await createTestRuntime({
      agent: { name: "deleted-anchor-timeout" },
      modules: [
        {
          logicalPath: "channels/deleted-anchor-timeout.ts",
          loadNamespace: async () => ({
            default: defineChannel({
              events: {
                async "session.ended"({ data }) {
                  channelEndedCalls.push(data.outcome);
                },
              },
              routes: [POST("/deleted-anchor-timeout", async () => new Response("ok"))],
            }),
          }),
        },
      ],
    });
    await test.run(async () => {
      const continuationToken = "http:deleted-anchor-timeout";
      const runtime = channelRuntime();
      const { anchor, owner, dispose } = await startHandedOffSession({
        channelKind: "channel:deleted-anchor-timeout",
        continuationToken,
        runtime,
      });
      const writer = getRun(anchor.runId).getWritable<Uint8Array>().getWriter();
      await writer.write(
        new TextEncoder().encode(
          encodeLine({
            at: "2026-10-01T00:00:00.000Z",
            facts: [{ data: { deliveryId: "orphaned-line" }, type: "delivery.admitted" }],
          }),
        ),
      );
      writer.releaseLock();

      const restoreWorld = await deleteOwnerDeployment(anchor.runId);
      try {
        await signalSessionTimeoutStep({
          ownerRunId: owner.runId,
          token: sessionCommandHookToken(anchor.runId),
        });

        await vi.waitFor(
          async () => {
            expect(await getRun(owner.runId).status).toBe("completed");
            expect(await getRun(anchor.runId).status).toBe("cancelled");
          },
          { timeout: 15_000 },
        );
        expect(channelEndedCalls).toEqual([]);
        await expect(runtime.resolveContinuation(continuationToken)).resolves.toBeUndefined();
      } finally {
        restoreWorld();
        dispose();
        await cancelIfActive(owner, anchor);
      }
    });
  });

  it("keeps failing when the anchor key lookup returns a non-deleted-deployment 404", async () => {
    const test = await createTestRuntime({ agent: { name: "deleted-anchor-negative-control" } });
    await test.run(async () => {
      const continuationToken = "http:deleted-anchor-negative-control";
      const runtime = channelRuntime();
      const { anchor, owner, dispose } = await startHandedOffSession({
        channelKind: "http",
        continuationToken,
        runtime,
      });
      const restoreWorld = await deleteOwnerDeployment(anchor.runId, "Project not found.");
      try {
        await sessions.end(anchor.runId);

        await vi.waitFor(
          async () => {
            expect(await getRun(owner.runId).status).toBe("failed");
          },
          { timeout: 15_000 },
        );
        await expect(getRun(anchor.runId).status).resolves.toBe("running");
      } finally {
        restoreWorld();
        dispose();
        await cancelIfActive(owner, anchor);
      }
    });
  });
});

async function startHandedOffSession(input: {
  readonly channelKind: string;
  readonly continuationToken: string;
  readonly runtime: Runtime;
}) {
  const anchor = await startSessionOwner(workflowEntry, [
    {
      kind: "initial",
      ownerDeploymentId: "dpl_a",
      sessionTimeoutMs: false,
      input: { message: "Alice starts the release checklist." },
      serializedContext: buildSerializedContext({
        acceptedDeploymentId: "dpl_a",
        channelKind: input.channelKind,
        continuationToken: input.continuationToken,
      }),
    },
  ]);
  const stream = captureTurnEvents(anchor);
  await stream.nextTurn();
  await waitForParkedTurnStep(anchor.runId);
  await input.runtime.dispatchSession({
    command: handoffFollowUp("dpl_b", "Bob reviews the checklist on deployment B.", "handoff-turn"),
    sessionId: anchor.runId,
  });
  await stream.nextTurn();
  const inboxToken = sessionInboxHookToken(sessionCommandHookToken(anchor.runId));
  let ownerRunId = "";
  await vi.waitFor(async () => {
    const holder = await waitForHookOwner(inboxToken);
    expect(holder.runId).not.toBe(anchor.runId);
    ownerRunId = holder.runId;
  });
  await waitForHook(anchor, { token: `${anchor.runId}:anchor` });
  await waitForParkedTurnStep(ownerRunId);
  await currentTestWorld().idle();
  return {
    anchor,
    owner: getRun(ownerRunId),
    dispose: () => stream.dispose(),
  };
}

type TranscriptRead = TranscriptData & { readonly predecessor: SessionPredecessor };

async function transcriptReadingRuntime(name: string) {
  const recorded: TranscriptRead[] = [];
  const test = await createTestRuntime({
    agent: { name },
    modules: [
      {
        logicalPath: "instructions/replaced-conversation.ts",
        loadNamespace: async () => ({
          default: defineDynamic(async (ctx) => {
            const predecessor = ctx.session.predecessor;
            if (predecessor === undefined) return null;
            const messages = await ctx.memo(predecessor.sessionId, async () => {
              const events = [];
              for await (const event of sessions.attach(predecessor.sessionId).stream({
                follow: false,
                startIndex: -2000,
              })) {
                events.push(event);
              }
              const transcript = transcriptOf(events, { maxMessages: 40 });
              recorded.push({ ...transcript, predecessor });
              return transcript.messages.map((message) => JSON.stringify(message));
            });
            return messages.length === 0
              ? null
              : defineInstructions({ content: messages.join("\n"), role: "user" });
          }),
        }),
      },
    ],
  });
  const reads = {
    async wait(): Promise<readonly TranscriptRead[]> {
      await vi.waitFor(() => expect(recorded).not.toHaveLength(0), { timeout: 30_000 });
      return recorded;
    },
  };
  return { reads, test };
}
