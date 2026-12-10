import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { MockLanguageModelV4 } from "ai/test";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";

import { createWorld } from "#compiled/@workflow/world-local/index.js";
import { createChannelAddress } from "#channel/channel-address.js";
import { createSession } from "#channel/session.js";
import { SessionNotActiveError } from "#shared/session-not-active-error.js";
import { conversationOf } from "#client/conversation.js";
import { contextStorage } from "#context/container.js";
import { HandleEventKey, SessionKey } from "#context/keys.js";
import { createToolExecuteWithAuth } from "#execution/tool-auth.js";
import { EVE_VERSION_ATTRIBUTE } from "#execution/eve-workflow-attributes.js";
import { registerInProcessRuntime } from "#execution/hosts.js";
import {
  sessionCommandHookToken,
  sessionInboxHookToken,
} from "#execution/session-inbox/address.js";
import { dispatchWorkflowSessionCommand } from "#hosts/workflow/runtime/workflow-runtime.js";
import { resolveInstalledPackageInfo } from "#internal/application/package.js";
import { createTestRuntime } from "#testing/app-harness.js";
import { createTestInProcessRuntime } from "#testing/workflow-emulator/runtime.js";
import { markMockModel } from "#internal/mock-model-identity.js";
import { textStreamResult, toolCallsStreamResult } from "#testing/approval-resume.js";
import { getRun, setWorld } from "#hosts/workflow/runtime/runtime.js";
import type { SessionStreamEvent } from "#protocol/session-event.js";
import { createStreamChecker, type Violation } from "#protocol/session-events/checker.js";
import { encodeLineBytes, isStoredLine } from "#protocol/session-events/envelope.js";
import { schemaViolation } from "#protocol/session-events/schemas.js";
import { createEventReader } from "#protocol/session-lines.js";
import {
  data,
  emptySessionView,
  foldEvents,
  latestData,
} from "#protocol/session-projection/public-view.js";
import { defineDynamic } from "#dynamic/definition.js";
import { defineAgent } from "#definitions/authoring/agent.js";
import { defineChannel, POST } from "#definitions/authoring/channel.js";
import { defineHook } from "#definitions/authoring/hook.js";
import { sessions } from "#server/index.js";
import { createBundledRuntimeCompiledArtifactsSource } from "#runtime/compiled-artifacts-source.js";
import { defineTool } from "#tools/definition.js";

async function readAllEvents(
  stream: ReadableStream<SessionStreamEvent>,
): Promise<SessionStreamEvent[]> {
  const reader = stream.getReader();
  const events: SessionStreamEvent[] = [];
  for (let next = await reader.read(); !next.done; next = await reader.read()) {
    events.push(next.value);
  }
  return events;
}

async function checkViolations(stream: ReadableStream<unknown>): Promise<Violation[]> {
  const checker = createStreamChecker({ validate: schemaViolation });
  const found: Violation[] = [];
  let position = 0;
  for await (const record of stream) {
    if (!isStoredLine(record)) throw new Error(`Line ${position} is not a stored line.`);
    found.push(...checker.check(record, position++));
  }
  return found;
}

type TestAppConfig = NonNullable<Parameters<typeof createTestRuntime>[0]>;

async function withCustomDataSession(
  options: {
    readonly name: string;
    readonly continuationToken: string;
    readonly model: MockLanguageModelV4;
    readonly channelName?: string;
    readonly adapterKind?: string;
    readonly channels?: TestAppConfig["channels"];
    readonly hooks?: TestAppConfig["hooks"];
    readonly tools?: TestAppConfig["tools"];
  },
  fn: (ctx: {
    readonly channelAddress: ReturnType<typeof createChannelAddress>;
    readonly runtime: ReturnType<typeof createTestInProcessRuntime>;
  }) => Promise<void>,
): Promise<void> {
  const test = await createTestRuntime({
    agent: {
      definition: defineAgent({
        model: defineDynamic(() => ({ model: options.model, modelContextWindowTokens: 200_000 })),
      }),
      name: options.name,
    },
    channels: options.channels,
    hooks: options.hooks,
    tools: options.tools,
  });

  await test.run(async () => {
    const runtime = createTestInProcessRuntime({
      compiledArtifactsSource: createBundledRuntimeCompiledArtifactsSource(),
    });
    const unregisterRuntime = registerInProcessRuntime(runtime);
    try {
      const channelName = options.channelName ?? "http";
      const channelAddress = createChannelAddress({
        adapter: { kind: options.adapterKind ?? channelName },
        channelName,
        continuationToken: options.continuationToken,
        runtime,
      });
      await fn({ channelAddress, runtime });
    } finally {
      unregisterRuntime();
      await runtime.dispose();
    }
  });
}

describe("custom data events integration", () => {
  it("streams custom data from hooks, tools, and server Session.emitData without triggering wildcard hooks", async () => {
    const wildcardSeen: string[] = [];
    let sessionStartedTurnScopeError: unknown;
    let callCount = 0;
    const model = markMockModel(
      new MockLanguageModelV4({
        doStream: async () => {
          callCount += 1;
          if (callCount === 1) {
            return toolCallsStreamResult([
              {
                input: JSON.stringify({ topic: "billing" }),
                toolCallId: "call_1",
                toolName: "investigate",
              },
            ]);
          }
          return textStreamResult("Investigation complete.");
        },
      }),
    );

    const investigate = defineTool({
      description: "Investigate a topic",
      inputSchema: z.object({ topic: z.string() }),
      async execute({ topic }, ctx) {
        ctx.emitData("preamble", { text: `Checking ${topic}...` }, { id: "p1" });
        ctx.emitData("preamble", { text: `Verified ${topic}.` }, { id: "p1" });
        return { ok: true };
      },
    });

    const titleHook = defineHook({
      events: {
        "session.started": (_event, ctx) => {
          try {
            ctx.emitData("status", "ok", { scope: "turn" });
          } catch (error) {
            sessionStartedTurnScopeError = error;
          }
        },
        "delivery.consumed": async (_event, ctx) => {
          ctx.emitData("session-title", { title: "Hook title" }, { id: "current" });
          await sessions.emitData(
            ctx.session.id,
            "background-tag",
            { tag: "from-eve-server" },
            { id: "tag" },
          );
        },
        "*": (event) => {
          wildcardSeen.push(event.type);
        },
      },
    });

    await withCustomDataSession(
      {
        continuationToken: "custom-data-session",
        hooks: { title: titleHook },
        model,
        name: "custom-data-agent",
        tools: { investigate },
      },
      async ({ channelAddress, runtime }) => {
        const delivery = await channelAddress.send("Check billing", { auth: null });
        await delivery.result();

        expect(sessionStartedTurnScopeError).toBeInstanceOf(Error);
        expect((sessionStartedTurnScopeError as Error).message).toMatch(
          /scope: "turn".*no turn is active/i,
        );

        const initialEvents = await readAllEvents(
          await runtime.getEventStream(delivery.sessionId, { follow: false }),
        );
        expect(latestData(foldEvents(emptySessionView(), initialEvents), "session-title")).toEqual({
          title: "Hook title",
        });

        const session = createSession(delivery.sessionId, runtime, {
          channelKind: "http",
          channelName: "http",
        });

        await session.emitData(
          "session-title",
          { title: "Updated server title" },
          { id: "current" },
        );

        let events: SessionStreamEvent[] = [];
        await vi.waitFor(async () => {
          events = await readAllEvents(
            await runtime.getEventStream(delivery.sessionId, { follow: false }),
          );
          expect(latestData(foldEvents(emptySessionView(), events), "session-title")).toEqual({
            title: "Updated server title",
          });
        });
        const streamViolations = await checkViolations(
          await runtime.getLineStream(delivery.sessionId, { follow: false }),
        );
        expect(streamViolations).toEqual([]);

        expect(wildcardSeen).not.toContain("data.emitted");

        const view = foldEvents(emptySessionView(), events);
        expect(latestData(view, "session-title")).toEqual({ title: "Updated server title" });
        expect(latestData(view, "background-tag")).toEqual({ tag: "from-eve-server" });
        expect(data(view, { kind: "session-title" })).toHaveLength(1);

        expect(callCount).toBe(2);
        const turnStarted = events.find((event) => event.type === "turn.started");
        expect(turnStarted).toBeDefined();
        const turnId = (turnStarted!.data as { readonly turnId: string }).turnId;
        expect(data(view, { kind: "preamble", turnId })).toMatchObject([
          { id: "p1", kind: "preamble", turnId, value: { text: "Verified billing." } },
        ]);

        const conversation = conversationOf(events);
        const assistantParts = conversation.messages
          .filter((message) => message.role === "assistant")
          .flatMap((message) => message.parts);
        expect(assistantParts.filter((part) => part.type === "data")).toEqual([
          {
            id: "p1",
            kind: "preamble",
            stepIndex: 0,
            type: "data",
            value: { text: "Verified billing." },
          },
        ]);

        await session.end();
        await expect(session.emitData("session-title", { title: "Late" })).rejects.toBeInstanceOf(
          SessionNotActiveError,
        );
      },
    );
  });

  it("delivers sessions.emitData() to live subscribers before an in-flight model step settles", async () => {
    let signalModelStarted!: () => void;
    const modelStarted = new Promise<void>((resolve) => {
      signalModelStarted = resolve;
    });
    let releaseModel!: () => void;
    const modelGate = new Promise<void>((resolve) => {
      releaseModel = resolve;
    });
    let modelSettledBeforeData = false;
    let modelDone = false;

    const model = markMockModel(
      new MockLanguageModelV4({
        doStream: async () => {
          signalModelStarted();
          await modelGate;
          modelDone = true;
          return textStreamResult("Done.");
        },
      }),
    );

    try {
      await withCustomDataSession(
        {
          continuationToken: "custom-data-mid-turn",
          model,
          name: "custom-data-mid-turn-agent",
        },
        async ({ channelAddress, runtime }) => {
          const delivery = await channelAddress.send("Generate a title while thinking", {
            auth: null,
          });
          const liveStream = await runtime.getEventStream(delivery.sessionId, { follow: true });
          const reader = liveStream.getReader();

          const liveEvents: SessionStreamEvent[] = [];
          let resolveDataArrived!: () => void;
          const dataArrived = new Promise<void>((resolve) => {
            resolveDataArrived = resolve;
          });

          const pump = (async () => {
            for (let next = await reader.read(); !next.done; next = await reader.read()) {
              liveEvents.push(next.value);
              if (next.value.type === "data.emitted") {
                modelSettledBeforeData = modelDone;
                resolveDataArrived();
              }
            }
          })();

          await modelStarted;
          await sessions.emitData(
            delivery.sessionId,
            "session-title",
            { title: "Ready mid-turn" },
            { id: "current" },
          );
          await dataArrived;

          expect(modelDone).toBe(false);
          expect(modelSettledBeforeData).toBe(false);
          expect(liveEvents.some((event) => event.type === "model.settled")).toBe(false);

          releaseModel();
          await delivery.result();
          await reader.cancel();
          await pump.catch(() => undefined);

          const streamViolations = await checkViolations(
            await runtime.getLineStream(delivery.sessionId, { follow: false }),
          );
          expect(streamViolations).toEqual([]);

          const replayEvents = await readAllEvents(
            await runtime.getEventStream(delivery.sessionId, { follow: false }),
          );
          expect(latestData(foldEvents(emptySessionView(), replayEvents), "session-title")).toEqual(
            {
              title: "Ready mid-turn",
            },
          );
        },
      );
    } finally {
      releaseModel();
    }
  });

  it("rejects sessions.emitData() called from a session.ended handler without appending after session.ended", async () => {
    let endedHandlerCalled = false;
    let endedEmitError: unknown;
    const endedChannel = defineChannel({
      events: {
        "session.ended": async (_event, ctx) => {
          endedHandlerCalled = true;
          try {
            await sessions.emitData(ctx.session.id, "after-end", { late: true });
          } catch (error) {
            endedEmitError = error;
          }
        },
      },
      routes: [POST("/test", async () => new Response("ok"))],
    });
    const model = markMockModel(
      new MockLanguageModelV4({
        doStream: async () => textStreamResult("Goodbye."),
      }),
    );

    await withCustomDataSession(
      {
        adapterKind: "channel:custom-ended",
        channelName: "custom-ended",
        channels: { "custom-ended": endedChannel },
        continuationToken: "custom-data-ended-hook",
        model,
        name: "custom-data-ended-hook-agent",
      },
      async ({ channelAddress, runtime }) => {
        const delivery = await channelAddress.send("Wrap up", { auth: null });
        await delivery.result();

        const session = createSession(delivery.sessionId, runtime, {
          channelKind: "channel:custom-ended",
          channelName: "custom-ended",
        });
        await session.end();

        await vi.waitFor(() => {
          expect(endedHandlerCalled).toBe(true);
        });
        expect(endedEmitError).toBeInstanceOf(SessionNotActiveError);
        expect(
          await checkViolations(await runtime.getLineStream(delivery.sessionId, { follow: false })),
        ).toEqual([]);
        const replayEvents = await readAllEvents(
          await runtime.getEventStream(delivery.sessionId, { follow: false }),
        );
        expect(replayEvents.at(-1)?.type).toBe("session.ended");
      },
    );
  });

  it("defers sessions.emitData() on a prewarmed unstarted session until session.started lands", async () => {
    const model = markMockModel(
      new MockLanguageModelV4({
        doStream: async () => textStreamResult("Hello!"),
      }),
    );

    await withCustomDataSession(
      {
        continuationToken: "custom-data-prewarmed",
        model,
        name: "custom-data-prewarmed-agent",
      },
      async ({ channelAddress, runtime }) => {
        const prewarmed = await channelAddress.create({ auth: null });
        await sessions.emitData(
          prewarmed.session.id,
          "session-title",
          { title: "Prewarmed title" },
          { id: "current" },
        );

        const delivery = await channelAddress.send("First message", { auth: null });
        await delivery.result();

        let replayEvents: SessionStreamEvent[] = [];
        await vi.waitFor(async () => {
          replayEvents = await readAllEvents(
            await runtime.getEventStream(prewarmed.session.id, { follow: false }),
          );
          expect(latestData(foldEvents(emptySessionView(), replayEvents), "session-title")).toEqual(
            { title: "Prewarmed title" },
          );
        });
        expect(replayEvents[0]?.type).toBe("session.started");
        expect(
          await checkViolations(
            await runtime.getLineStream(prewarmed.session.id, { follow: false }),
          ),
        ).toEqual([]);
      },
    );
  });

  it("appends out-of-band data directly to an active Workflow World stream while a step writer stays open", async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "eve-custom-data-world-"));
    const world = createWorld({ dataDir });
    setWorld(world);
    try {
      const deploymentId = await world.getDeploymentId();
      const created = await world.events.create(null, {
        eventType: "run_created",
        specVersion: 2,
        eventData: {
          allowReservedAttributes: true,
          attributes: { [EVE_VERSION_ATTRIBUTE]: resolveInstalledPackageInfo().version },
          deploymentId,
          workflowName: "test",
          input: [],
        },
      });
      const runId = created.run!.runId;
      await world.events.create(runId, {
        eventType: "hook_created",
        specVersion: 2,
        correlationId: `hook_${runId}`,
        eventData: {
          token: sessionInboxHookToken(sessionCommandHookToken(runId)),
          metadata: new TextEncoder().encode(`devl${JSON.stringify([{ sessionId: 1 }, runId])}`),
        },
      });

      const stepOps: Promise<void>[] = [];
      const stepWriter = getRun(runId).getWritable<Uint8Array>({ ops: stepOps }).getWriter();
      const at = "2026-12-08T00:00:00.000Z";
      await stepWriter.write(
        encodeLineBytes({
          at,
          facts: [{ type: "session.started", data: {} }],
        }),
      );

      const readable = getRun(runId).getReadable<Uint8Array>();
      const reader = readable.getReader();
      const decoder = new TextDecoder();

      const firstChunk = await reader.read();
      expect(firstChunk.done).toBe(false);

      const emitResult = await dispatchWorkflowSessionCommand({
        sessionId: runId,
        command: {
          kind: "emit-data",
          data: {
            kind: "session-title",
            value: { title: "World mid-turn" },
            id: "current",
          },
        },
      });
      expect(emitResult).toMatchObject({ status: "accepted", sessionId: runId });

      const secondChunk = await reader.read();
      expect(secondChunk.done).toBe(false);
      const emittedLine = JSON.parse(decoder.decode(secondChunk.value).trim()) as unknown;
      expect(emittedLine).toMatchObject({
        outOfBand: true,
        facts: [
          {
            type: "data.emitted",
            data: { kind: "session-title", id: "current", value: { title: "World mid-turn" } },
          },
        ],
      });

      await stepWriter.write(
        encodeLineBytes({
          at,
          facts: [{ type: "session.ended", data: { outcome: "completed" } }],
        }),
      );
      await stepWriter.close();
      await Promise.all(stepOps);

      const thirdChunk = await reader.read();
      expect(thirdChunk.done).toBe(false);
      expect((await reader.read()).done).toBe(true);

      const checker = createStreamChecker({ validate: schemaViolation });
      const eventReader = createEventReader();
      const rawLines = [firstChunk.value, secondChunk.value, thirdChunk.value].map((chunk) =>
        JSON.parse(decoder.decode(chunk).trim()),
      );
      const allEvents: SessionStreamEvent[] = [];
      const violations: Violation[] = [];
      rawLines.forEach((raw, index) => {
        if (!isStoredLine(raw)) throw new Error(`Line ${index} is not a stored line.`);
        violations.push(...checker.check(raw, index));
        allEvents.push(...eventReader.read(raw, index));
      });
      expect(violations).toEqual([]);
      expect(latestData(foldEvents(emptySessionView(), allEvents), "session-title")).toEqual({
        title: "World mid-turn",
      });

      const lateResult = await dispatchWorkflowSessionCommand({
        sessionId: runId,
        command: {
          kind: "emit-data",
          data: {
            kind: "session-title",
            value: { title: "After close" },
            id: "current",
          },
        },
      });
      expect(lateResult).toEqual({ status: "no_active_session" });
    } finally {
      setWorld(undefined);
      await world.close?.();
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it("flushes tool ctx.emitData writes before execute resolves and propagates write errors", async () => {
    const testRuntime = await createTestRuntime({ tools: [] });
    const order: string[] = [];
    const deferred = Promise.withResolvers<void>();

    const execute = createToolExecuteWithAuth({
      scope: "emitter",
      execute: async (_input: Record<string, never>, ctx) => {
        ctx.emitData("progress", { pct: 50 });
        order.push("execute-returning");
        return "done";
      },
    });

    await testRuntime.runAsSession({ sessionId: "session_flush" }, async () => {
      contextStorage.getStore()?.setVirtualContext(HandleEventKey, async () => {
        await deferred.promise;
        order.push("flushed");
      });

      const runPromise = execute(
        {},
        {
          abortSignal: new AbortController().signal,
          messages: [],
          toolCallId: "call_1",
        },
      ) as Promise<string>;

      let resolved = false;
      void runPromise.then(() => {
        resolved = true;
      });
      await Promise.resolve();
      await Promise.resolve();
      expect(order).toEqual(["execute-returning"]);
      expect(resolved).toBe(false);

      deferred.resolve();
      await expect(runPromise).resolves.toBe("done");
      expect(order).toEqual(["execute-returning", "flushed"]);
    });

    await testRuntime.runAsSession({ sessionId: "session_write_fail" }, async () => {
      contextStorage.getStore()?.setVirtualContext(HandleEventKey, async () => {
        throw new Error("stream write failed");
      });
      await expect(
        execute(
          {},
          {
            abortSignal: new AbortController().signal,
            messages: [],
            toolCallId: "call_2",
          },
        ),
      ).rejects.toThrow("stream write failed");
    });

    const settledWrite = vi.fn();
    const throwingTool = createToolExecuteWithAuth({
      scope: "emitter-throws",
      execute: async (_input: Record<string, never>, ctx) => {
        ctx.emitData("progress", { pct: 10 });
        throw new Error("tool boom");
      },
    });
    await testRuntime.runAsSession({ sessionId: "session_tool_throws" }, async () => {
      contextStorage.getStore()?.setVirtualContext(HandleEventKey, async () => {
        settledWrite();
        throw new Error("secondary write failure");
      });
      await expect(
        throwingTool(
          {},
          {
            abortSignal: new AbortController().signal,
            messages: [],
            toolCallId: "call_3",
          },
        ),
      ).rejects.toThrow("tool boom");
      expect(settledWrite).toHaveBeenCalledTimes(1);
    });
  });

  it("supports streaming AsyncIterable tools calling ctx.emitData and rejects turn scope without an active turn", async () => {
    const testRuntime = await createTestRuntime({ tools: [] });
    const emitted: unknown[] = [];
    const streamingExecute = createToolExecuteWithAuth({
      scope: "streaming-emitter",
      async *execute(_input: Record<string, never>, ctx) {
        ctx.emitData("progress", { step: 1 });
        yield "chunk-1";
        ctx.emitData("progress", { step: 2 });
        yield "chunk-2";
      },
    });
    await testRuntime.runAsSession({ sessionId: "session_streaming" }, async () => {
      contextStorage.getStore()?.setVirtualContext(HandleEventKey, async (publication) => {
        emitted.push(publication);
      });
      const iterable = streamingExecute(
        {},
        {
          abortSignal: new AbortController().signal,
          messages: [],
          toolCallId: "call_stream",
        },
      ) as AsyncIterable<string>;
      const chunks: string[] = [];
      for await (const chunk of iterable) chunks.push(chunk);
      expect(chunks).toEqual(["chunk-1", "chunk-2"]);
      expect(emitted).toHaveLength(2);
    });

    const toolExecute = createToolExecuteWithAuth({
      scope: "turn-scoped",
      execute: (_input: Record<string, never>, ctx) => {
        ctx.emitData("status", "ok", { scope: "turn" });
        return "ok";
      },
    });
    await testRuntime.runAsSession({ sessionId: "session_no_turn" }, async () => {
      contextStorage.getStore()?.set(SessionKey, {
        auth: { current: null, initiator: null },
        sessionId: "session_no_turn",
        turn: undefined as never,
      });
      await expect(
        toolExecute(
          {},
          {
            abortSignal: new AbortController().signal,
            messages: [],
            toolCallId: "call_no_turn",
          },
        ),
      ).rejects.toThrow(/scope: "turn".*no turn is active/i);
    });
  });
});
