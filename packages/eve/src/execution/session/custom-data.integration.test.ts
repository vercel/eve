import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { MockLanguageModelV4 } from "ai/test";
import { describe, expect, it, vi } from "vitest";

import { createWorld } from "@workflow/world-local";
import { createChannelAddress } from "#channel/channel-address.js";
import { createSession } from "#channel/session.js";
import { SessionNotActiveError } from "#shared/session-not-active-error.js";
import { registerInProcessRuntime } from "#execution/hosts.js";
import { createDualHostedRuntime } from "#hosts/world/hosted-runtime.js";
import { createTestRuntime } from "#testing/app-harness.js";
import { createLocalRuntime } from "#hosts/local/runtime.js";
import { markMockModel } from "#internal/mock-model-identity.js";
import { textStreamResult } from "#testing/scripted-model.js";
import { setWorld } from "#hosts/workflow/runtime/runtime.js";
import type { SessionStreamEvent } from "#protocol/session-event.js";
import { createStreamChecker, type Violation } from "#protocol/session-events/checker.js";
import { isStoredLine } from "#protocol/session-events/envelope.js";
import { schemaViolation } from "#protocol/session-events/schemas.js";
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
import { createBundledRuntimeCompiledArtifactsSource } from "#execution/session/runtime-artifacts-source.js";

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
  },
  fn: (ctx: {
    readonly channelAddress: ReturnType<typeof createChannelAddress>;
    readonly runtime: ReturnType<typeof createLocalRuntime>;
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
  });

  await test.run(async () => {
    const runtime = createLocalRuntime({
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

describe("server sessions.emitData and Workflow World custom data integration", () => {
  it("streams custom data from hooks and Session.emitData, enforces turn-scope errors, and rejects after session.end()", async () => {
    let sessionStartedTurnScopeError: unknown;
    const model = markMockModel(
      new MockLanguageModelV4({
        doStream: async () => textStreamResult("Done."),
      }),
    );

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
      },
    });

    await withCustomDataSession(
      {
        continuationToken: "custom-data-session",
        hooks: { title: titleHook },
        model,
        name: "custom-data-agent",
      },
      async ({ channelAddress, runtime }) => {
        const delivery = await channelAddress.send("Check billing", { auth: null });
        await delivery.result();

        expect(sessionStartedTurnScopeError).toBeInstanceOf(Error);
        expect((sessionStartedTurnScopeError as Error).message).toMatch(
          /scope: "turn".*no turn is active/i,
        );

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
        expect(
          await checkViolations(await runtime.getLineStream(delivery.sessionId, { follow: false })),
        ).toEqual([]);
        const view = foldEvents(emptySessionView(), events);
        expect(latestData(view, "background-tag")).toEqual({ tag: "from-eve-server" });
        expect(data(view, { kind: "session-title" })).toHaveLength(1);

        await session.end();
        await expect(session.emitData("session-title", { title: "Late" })).rejects.toBeInstanceOf(
          SessionNotActiveError,
        );
      },
    );
  });

  it("delivers sessions.emitData() to live subscribers mid-turn, defers on prewarmed sessions, and rejects in session.ended", async () => {
    const modelStarted = Promise.withResolvers<void>();
    const modelGate = Promise.withResolvers<void>();
    let modelDone = false;
    let modelSettledBeforeData = false;
    let endedEmitError: unknown;

    const endedChannel = defineChannel({
      events: {
        "session.ended": async (_event, ctx) => {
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
        doStream: async () => {
          modelStarted.resolve();
          await modelGate.promise;
          modelDone = true;
          return textStreamResult("Done.");
        },
      }),
    );

    try {
      await withCustomDataSession(
        {
          adapterKind: "channel:custom-ended",
          channelName: "custom-ended",
          channels: { "custom-ended": endedChannel },
          continuationToken: "custom-data-mid-turn",
          model,
          name: "custom-data-mid-turn-agent",
        },
        async ({ channelAddress, runtime }) => {
          const prewarmed = await channelAddress.create({ auth: null });
          await sessions.emitData(
            prewarmed.session.id,
            "prewarm-title",
            { title: "Prewarmed title" },
            { id: "prewarm" },
          );

          const delivery = await channelAddress.send("Generate a title while thinking", {
            auth: null,
          });
          const reader = (
            await runtime.getEventStream(delivery.sessionId, { follow: true })
          ).getReader();
          const dataArrived = Promise.withResolvers<void>();
          const liveEvents: SessionStreamEvent[] = [];
          const pump = (async () => {
            for (let next = await reader.read(); !next.done; next = await reader.read()) {
              liveEvents.push(next.value);
              if (next.value.type === "data.emitted" && next.value.data.kind === "session-title") {
                modelSettledBeforeData = modelDone;
                dataArrived.resolve();
              }
            }
          })();

          await modelStarted.promise;
          await sessions.emitData(
            delivery.sessionId,
            "session-title",
            { title: "Ready mid-turn" },
            { id: "current" },
          );
          await dataArrived.promise;

          expect(modelDone).toBe(false);
          expect(modelSettledBeforeData).toBe(false);
          expect(liveEvents.some((event) => event.type === "model.settled")).toBe(false);

          modelGate.resolve();
          await delivery.result();
          await reader.cancel();
          await pump.catch(() => undefined);

          const session = createSession(delivery.sessionId, runtime, {
            channelKind: "channel:custom-ended",
            channelName: "custom-ended",
          });
          await session.end();
          await vi.waitFor(() => {
            expect(endedEmitError).toBeInstanceOf(SessionNotActiveError);
          });

          const replayEvents = await readAllEvents(
            await runtime.getEventStream(delivery.sessionId, { follow: false }),
          );
          expect(replayEvents[0]?.type).toBe("session.started");
          expect(replayEvents.at(-1)?.type).toBe("session.ended");
          const view = foldEvents(emptySessionView(), replayEvents);
          expect(latestData(view, "prewarm-title")).toEqual({ title: "Prewarmed title" });
          expect(latestData(view, "session-title")).toEqual({ title: "Ready mid-turn" });
          expect(
            await checkViolations(
              await runtime.getLineStream(delivery.sessionId, { follow: false }),
            ),
          ).toEqual([]);
        },
      );
    } finally {
      modelGate.resolve();
    }
  });

  it("appends out-of-band data directly to an active WorldActor session stream and rejects after close", async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "eve-custom-data-world-"));
    const world = createWorld({ dataDir });
    setWorld(world);
    const model = markMockModel(
      new MockLanguageModelV4({
        doStream: async () => textStreamResult("Done."),
      }),
    );
    const test = await createTestRuntime({
      agent: {
        definition: defineAgent({
          model: defineDynamic(() => ({ model, modelContextWindowTokens: 200_000 })),
        }),
        name: "custom-data-world-actor",
      },
    });
    try {
      await test.run(async () => {
        const runtime = createDualHostedRuntime({
          compiledArtifactsSource: createBundledRuntimeCompiledArtifactsSource(),
        });
        try {
          const handle = await runtime.createSession({
            adapter: { kind: "http" },
            auth: null,
            input: { message: "Start session" },
          });
          await vi.waitFor(async () => {
            const events = await readAllEvents(
              await runtime.getEventStream(handle.sessionId, { follow: false }),
            );
            expect(events.some((event) => event.type === "turn.settled")).toBe(true);
          });

          const emitResult = await runtime.dispatchSession({
            command: {
              data: { id: "current", kind: "session-title", value: { title: "World mid-turn" } },
              kind: "emit-data",
            },
            sessionId: handle.sessionId,
          });
          expect(emitResult).toMatchObject({ sessionId: handle.sessionId, status: "accepted" });

          const allEvents = await readAllEvents(
            await runtime.getEventStream(handle.sessionId, { follow: false }),
          );
          expect(latestData(foldEvents(emptySessionView(), allEvents), "session-title")).toEqual({
            title: "World mid-turn",
          });
          expect(
            await checkViolations(await runtime.getLineStream(handle.sessionId, { follow: false })),
          ).toEqual([]);

          await runtime.dispatchSession({
            command: { deliveryId: "reset-1", kind: "reset" },
            sessionId: handle.sessionId,
          });

          const lateResult = await runtime.dispatchSession({
            command: {
              data: { id: "current", kind: "session-title", value: { title: "After close" } },
              kind: "emit-data",
            },
            sessionId: handle.sessionId,
          });
          expect(lateResult).toEqual({ status: "no_active_session" });
        } finally {
          await runtime.close();
        }
      });
    } finally {
      setWorld(undefined);
      await world.close?.();
      fs.rmSync(dataDir, { force: true, recursive: true });
    }
  });
});
