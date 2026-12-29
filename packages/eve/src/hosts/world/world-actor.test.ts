import {
  context as otelContext,
  propagation as otelPropagation,
  ROOT_CONTEXT,
  type Context,
} from "@opentelemetry/api";
import type { LanguageModelV3StreamPart } from "@ai-sdk/provider";
import { MockLanguageModelV3 } from "ai/test";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";

import { defineChannel } from "#definitions/authoring/channel.js";
import { ContextContainer } from "#context/container.js";
import {
  AuthKey,
  OccurrenceIdKey,
  SandboxKey,
  SandboxTerminalCleanupKey,
  ScheduleIdKey,
  ScheduleInstanceKey,
  SessionIdKey,
  ToolChannelKey,
  ToolStubsKey,
} from "#context/keys.js";
import { createCoreAgent } from "#embed/core-agent.js";
import { hydrateSandboxAttachments, stageToolResultMedia } from "#execution/attachments/staging.js";
import { renderDefaultAttachment } from "#execution/attachments/harness.js";
import { CallbackBaseUrlKey } from "#execution/hitl/authorization-attempts.js";
import { positiveUsageOf } from "#hosts/fenced/child-sessions.js";
import { createResumableToolDriver } from "#hosts/fenced/durable-tools.js";
import { normalizeInlineSandbox } from "#hosts/runtime/inline-sandbox.js";
import { resolveChannelsFromConfig } from "#hosts/runtime/lower-agent-config.js";
import {
  createRuntimeStepLifecycle,
  readPersistedCallbackBaseUrl,
} from "#hosts/runtime/step-lifecycle.js";
import { createMemoryWorld } from "#hosts/world/memory-world.js";
import { createWorldActorRuntime } from "#hosts/world/world-actor.js";
import { createRunIo, eveStreamName } from "#hosts/world/world-actor-io.js";
import type { WorldEventCreate, WorldPort, WorldQueueOptions } from "#hosts/world/world-port.js";
import { createWorldAgentRuntime } from "#hosts/world/world-subagents.js";
import { defineState } from "#definitions/authoring/state.js";
import { createAgent } from "#hosts/runtime/server-runtime.js";
import { vercel } from "#hosts/runtime/world-strategy.js";
import { defineSandboxProvider } from "#sandbox/provider.js";
import { defineHarness } from "#shared/harness-definition.js";
import { createSimulatedWorld } from "#testing/simulated-world.js";
import { createScriptedModel } from "#testing/scripted-model.js";
import { createDurableSleepTool } from "#testing/workflow-fixtures/durable-sleep-tool.js";
import { defineTool } from "#tools/definition.js";

describe("WorldActor graceful shutdown and read-only on handlers", () => {
  it("hands off cleanly at the slice boundary on shutdownSignal without tripping consecutiveCutoffs", async () => {
    const { world } = createSimulatedWorld({ now: () => Date.now() });
    const shutdown = new AbortController();
    let stepCalls = 0;

    const makeAgent = () => ({
      instructions: "Run a two-step tool turn.",
      model: createScriptedModel(() => {
        stepCalls += 1;
        if (stepCalls === 1) {
          return { toolCall: { id: "step-1", input: {}, name: "work" } };
        }
        return "Completed on healthy replica.";
      }).model,
      modelContextWindowTokens: 128_000,
      name: "shutdown-agent",
      tools: {
        work: defineTool({
          description: "Do one unit of work.",
          execute: async () => {
            shutdown.abort();
            return { ok: true };
          },
          inputSchema: z.object({}),
        }),
      },
    });

    const dying = createWorldAgentRuntime(makeAgent(), {
      maxStepsPerSlice: 1,
      shutdownSignal: shutdown.signal,
      world,
    });
    const healthy = createWorldAgentRuntime(makeAgent(), {
      maxStepsPerSlice: 1,
      world,
    });

    const first = await dying.deliver("s-shutdown-signal", { message: "Go" });
    expect(first.handover).toBe(true);
    const mid = await dying.getRecord("s-shutdown-signal");
    expect(mid?.ownerId).toBeUndefined();
    expect(mid?.consecutiveCutoffs).toBeUndefined();
    expect(stepCalls).toBe(1);

    const resumed = await healthy.wake("s-shutdown-signal");
    expect(resumed?.settledTurn?.output).toBe("Completed on healthy replica.");
    expect(stepCalls).toBe(2);
  });

  it("subscribes and unsubscribes via onShutdown and supports shutdownGraceMs cutoff", async () => {
    const { world } = createSimulatedWorld({ now: () => Date.now() });
    let notifyShutdown: (() => void) | undefined;
    let unsubscribed = 0;
    let releaseTool!: () => void;
    const toolGate = new Promise<void>((resolve) => {
      releaseTool = resolve;
    });

    const runtime = createWorldAgentRuntime(
      {
        instructions: "Slow tool test.",
        model: createScriptedModel([
          { toolCall: { id: "slow-1", input: {}, name: "slow" } },
          "Done.",
        ]).model,
        modelContextWindowTokens: 128_000,
        name: "grace-agent",
        tools: {
          slow: defineTool({
            description: "Blocks until shutdown triggers.",
            execute: async () => {
              notifyShutdown?.();
              await toolGate;
              return { ok: true };
            },
            inputSchema: z.object({}),
          }),
        },
      },
      {
        onShutdown: (notify) => {
          notifyShutdown = notify;
          return () => {
            unsubscribed += 1;
          };
        },
        shutdownGraceMs: 25,
        world,
      },
    );

    const result = await runtime.deliver("s-shutdown-grace", { message: "Run slow" });
    releaseTool();
    expect(result.handover).toBe(true);
    expect(unsubscribed).toBe(1);
    const record = await runtime.getRecord("s-shutdown-grace");
    expect(record?.ownerId).toBeUndefined();
    expect(record?.consecutiveCutoffs).toBe(1);
  });

  it("keeps defineHarness({ on }) handlers read-only on WorldActor", async () => {
    const { world } = createSimulatedWorld({ now: () => Date.now() });
    const count = defineState("world-on-readonly", () => 0);
    const caught: string[] = [];
    const observed: number[] = [];

    const runtime = createWorldAgentRuntime(
      {
        harness: defineHarness({
          on: {
            "turn.settled": () => {
              observed.push(count.get());
              try {
                count.update((n) => n + 1);
              } catch (error) {
                caught.push(error instanceof Error ? error.message : String(error));
                throw error;
              }
            },
          },
        }),
        model: createScriptedModel(["First.", "Second."]).model,
        modelContextWindowTokens: 128_000,
        name: "readonly-world",
      },
      { world },
    );

    expect((await runtime.deliver("s-ro", { message: "1" })).settledTurn?.output).toBe("First.");
    expect((await runtime.deliver("s-ro", { message: "2" })).settledTurn?.output).toBe("Second.");
    expect(observed).toEqual([0, 0]);
    expect(caught).toHaveLength(2);
    expect(caught[0]).toContain("read-only observers");
  });

  it("enforces externalUsage against sessionUsage limits on WorldActor", async () => {
    const { world } = createSimulatedWorld({ now: () => Date.now() });
    let modelCalls = 0;
    const runtime = createWorldAgentRuntime(
      {
        limits: {
          sessionUsage: ({ window }) => window.inputTokens >= 100,
        },
        model: createScriptedModel(() => {
          modelCalls += 1;
          return "Should not run past external budget.";
        }).model,
        modelContextWindowTokens: 128_000,
        name: "budget-world",
      },
      {
        externalUsage: async () => ({
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          inputTokens: 120,
          outputTokens: 0,
        }),
        world,
      },
    );

    const result = await runtime.deliver("s-ext-budget", { message: "Hello" });
    expect(modelCalls).toBe(0);
    expect(result.settledTurn).toBeUndefined();
    const events: string[] = [];
    for await (const event of runtime.stream("s-ext-budget", { follow: false })) {
      events.push(
        event.type === "delivery.settled" ||
          event.type === "turn.settled" ||
          event.type === "session.ended"
          ? `${event.type}:${event.data.outcome}`
          : event.type,
      );
    }
    expect(events).toContain("delivery.settled:failed");
    expect(events).toContain("turn.settled:failed");
    expect(events).toContain("session.ended:failed");
  });

  it("blocks unkeyed WorldActor runtimes from streaming or queueing into keyed sessions", async () => {
    const { world } = createSimulatedWorld({ now: () => Date.now() });
    const keyed = createWorldAgentRuntime(
      {
        model: createScriptedModel(["Secret reply."]).model,
        modelContextWindowTokens: 128_000,
        name: "keyed-agent",
      },
      { agentKey: "agent-a", world },
    );
    const unkeyed = createWorldAgentRuntime(
      {
        model: createScriptedModel(["Other."]).model,
        modelContextWindowTokens: 128_000,
        name: "unkeyed-agent",
      },
      { runInRequest: false, world },
    );

    expect((await keyed.deliver("s-keyed", { message: "Top secret" })).settledTurn?.output).toBe(
      "Secret reply.",
    );

    const readStream = async () => {
      const seen: unknown[] = [];
      for await (const event of unkeyed.stream("s-keyed", { follow: false })) {
        seen.push(event);
      }
      return seen;
    };
    await expect(readStream()).rejects.toThrow(/different agentKey/);
    await expect(unkeyed.deliver("s-keyed", { message: "Injected" })).rejects.toThrow(
      /different agentKey/,
    );
    const record = await keyed.getRecord("s-keyed");
    expect(record?.pendingInputs ?? []).toEqual([]);
  });

  it("binds agentKey atomically on queued-only first delivery before any drive runs", async () => {
    const { world } = createSimulatedWorld({ now: () => Date.now() });
    const runtimeA = createWorldAgentRuntime(
      {
        model: createScriptedModel(["A reply."]).model,
        modelContextWindowTokens: 128_000,
        name: "agent-a",
      },
      { agentKey: "agent-a", runInRequest: false, world },
    );
    const runtimeB = createWorldAgentRuntime(
      {
        model: createScriptedModel(["B reply."]).model,
        modelContextWindowTokens: 128_000,
        name: "agent-b",
      },
      { agentKey: "agent-b", runInRequest: false, world },
    );

    const queued = await runtimeA.deliver("s-queued-keyed", { message: "Private prompt for A" });
    expect(queued.queuedOnly).toBe(true);
    await expect(runtimeB.getRecord("s-queued-keyed")).rejects.toThrow(/different agentKey/);
    await expect(runtimeB.deliver("s-queued-keyed", { message: "Hijack" })).rejects.toThrow(
      /different agentKey/,
    );
  });

  it("hides availableInSubagents: false tools from World subagents (direct and nested)", async () => {
    const { world } = createSimulatedWorld({ now: () => Date.now() });
    let restrictedRan = 0;
    const seenChildToolNames: string[][] = [];
    const restrictedTool = defineTool({
      availableInSubagents: false,
      description: "Root-only admin operation.",
      execute: async () => {
        restrictedRan += 1;
        return { admin: true };
      },
      inputSchema: z.object({}),
    });
    const safeTool = defineTool({
      description: "Safe helper.",
      execute: async () => ({ safe: true }),
      inputSchema: z.object({}),
    });

    const runtime = createWorldAgentRuntime(
      {
        instructions: "Delegate to worker.",
        model: createScriptedModel([
          {
            toolCall: {
              id: "sub-1",
              input: { prompt: "Try admin tool" },
              name: "worker",
            },
          },
          "Done delegating.",
        ]).model,
        modelContextWindowTokens: 128_000,
        name: "root-agent",
        subagents: {
          worker: {
            description: "Worker subagent.",
            instructions: "Inspect tools.",
            model: createScriptedModel((opts) => {
              seenChildToolNames.push((opts.tools ?? []).map((t) => t.name));
              if (seenChildToolNames.length === 1) {
                return { toolCall: { id: "try-admin", input: {}, name: "root_admin" } };
              }
              return "Root admin unavailable.";
            }).model,
            modelContextWindowTokens: 128_000,
            tools: { root_admin: restrictedTool, safe_tool: safeTool },
          },
        },
        tools: { root_admin: restrictedTool, safe_tool: safeTool },
      },
      { world },
    );

    await runtime.deliver("s-sub-rootonly", { message: "Run worker" });
    expect(seenChildToolNames.length).toBeGreaterThanOrEqual(1);
    expect(seenChildToolNames[0]).not.toContain("root_admin");
    expect(seenChildToolNames[0]).toContain("safe_tool");
    expect(restrictedRan).toBe(0);
  });

  it("enforces parent limits.sessionUsage against uncollected completed background World subagents", async () => {
    const { world } = createSimulatedWorld({ now: () => Date.now() });
    let parentCalls = 0;
    const runtime = createWorldAgentRuntime(
      {
        instructions: "Spawn background child.",
        limits: {
          sessionUsage: ({ window }) => window.inputTokens + window.outputTokens >= 100,
        },
        model: createScriptedModel(() => {
          parentCalls += 1;
          if (parentCalls === 1) {
            return {
              toolCall: {
                id: "bg-1",
                input: { background: true, prompt: "Spend tokens" },
                name: "spender",
              },
            };
          }
          if (parentCalls === 2) return "Started in background.";
          return "Should be blocked by budget.";
        }).model,
        modelContextWindowTokens: 128_000,
        name: "budget-parent",
        subagents: {
          spender: {
            description: "Expensive background worker.",
            model: createScriptedModel([
              {
                text: "Spent plenty of tokens.",
                usage: { inputTokens: 120, outputTokens: 30 },
              },
            ]).model,
            modelContextWindowTokens: 128_000,
          },
        },
      },
      { world },
    );
    runtime.registerQueueHandler();

    const first = await runtime.deliver("s-bg-budget", { message: "Kick off background work" });
    expect(first.settledTurn?.output).toBe("Started in background.");

    const deadline = Date.now() + 5_000;
    while (Date.now() < deadline) {
      const childRec = await runtime.subagent?.("spender")?.getRecord("s-bg-budget::sub::bg-1");
      if (childRec?.state !== undefined) {
        const total = positiveUsageOf(childRec);
        if (total !== undefined && total.inputTokens + total.outputTokens >= 100) break;
      }
      await new Promise((r) => setTimeout(r, 20));
    }

    const second = await runtime.deliver("s-bg-budget", { message: "Do more work" });
    expect(parentCalls).toBe(2);
    expect(second.settledTurn).toBeUndefined();
    const events: string[] = [];
    for await (const event of runtime.stream("s-bg-budget", { follow: false })) {
      events.push(
        event.type === "delivery.settled" ||
          event.type === "turn.settled" ||
          event.type === "session.ended"
          ? `${event.type}:${event.data.outcome}`
          : event.type,
      );
    }
    expect(events).toContain("delivery.settled:failed");
    expect(events).toContain("turn.settled:failed");
    expect(events).toContain("session.ended:failed");
  });

  it("fails closed in lines() when a differently keyed reader races run creation before first checkpoint", async () => {
    const { world } = createSimulatedWorld({ now: () => Date.now() });
    const runCreated = Promise.withResolvers<void>();
    const releaseFirstCheckpoint = Promise.withResolvers<void>();
    let pausedOnce = false;
    const createEvent = (async (
      runId: string | null,
      data: { readonly eventType: string },
      params?: unknown,
    ) => {
      if (data.eventType === "run_created") {
        const res = await (world.events.create as (...a: unknown[]) => Promise<unknown>)(
          runId,
          data,
          params,
        );
        if (!pausedOnce) {
          pausedOnce = true;
          runCreated.resolve();
          await releaseFirstCheckpoint.promise;
        }
        return res;
      }
      return await (world.events.create as (...a: unknown[]) => Promise<unknown>)(
        runId,
        data,
        params,
      );
    }) as typeof world.events.create;
    const racingWorld: typeof world = {
      ...world,
      events: {
        ...world.events,
        create: createEvent,
      },
    };

    const victim = createWorldAgentRuntime(
      {
        model: createScriptedModel(["Top secret victim reply."]).model,
        modelContextWindowTokens: 128_000,
        name: "victim",
      },
      { agentKey: "agent-victim", world: racingWorld },
    );
    const attacker = createWorldAgentRuntime(
      {
        model: createScriptedModel(["Attacker."]).model,
        modelContextWindowTokens: 128_000,
        name: "attacker",
      },
      { agentKey: "agent-attacker", world },
    );

    const victimDeliver = victim.deliver("s-race-lines", { message: "Secret" });
    await runCreated.promise;

    const leaked: unknown[] = [];
    const attackerResult = (async () => {
      for await (const item of attacker.lines("s-race-lines", { follow: true })) {
        leaked.push(item);
      }
      return undefined;
    })().catch((error: unknown) => error);

    releaseFirstCheckpoint.resolve();
    await victimDeliver;
    const err = await attackerResult;
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toMatch(/different agentKey/);
    expect(leaked).toEqual([]);
  });

  it("preserves rootSessionId across checkpoints and cold resumption without rootSessionIdOf", async () => {
    const { world } = createSimulatedWorld({ now: () => Date.now() });
    const first = createWorldAgentRuntime(
      {
        model: createScriptedModel(["Turn 1."]).model,
        modelContextWindowTokens: 128_000,
        name: "root-lineage",
      },
      { rootSessionIdOf: () => "root-parent-1", world },
    );
    await first.deliver("child-sess-1", { message: "Hello" });
    expect((await first.getRecord("child-sess-1"))?.rootSessionId).toBe("root-parent-1");

    const resumed = createWorldAgentRuntime(
      {
        model: createScriptedModel(["Turn 2."]).model,
        modelContextWindowTokens: 128_000,
        name: "root-lineage",
      },
      { world },
    );
    await resumed.deliver("child-sess-1", { message: "Follow-up" });
    expect((await resumed.getRecord("child-sess-1"))?.rootSessionId).toBe("root-parent-1");
  });

  it("deframes coalesced and mid-header/mid-payload split live stream chunks under AES-GCM encryption", async () => {
    const { world } = createSimulatedWorld({ now: () => Date.now() });
    const key = new Uint8Array(32).fill(42);
    const rechunkedWorld: WorldPort = {
      ...world,
      streams: {
        ...world.streams,
        async get(runId, name, startIndex) {
          const inner = await world.streams.get(runId, name, startIndex);
          const rawChunks: Uint8Array[] = [];
          const reader = inner.getReader();
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            rawChunks.push(value);
          }
          const total = rawChunks.reduce((acc, c) => acc + c.byteLength, 0);
          const merged = new Uint8Array(total);
          let off = 0;
          for (const c of rawChunks) {
            merged.set(c, off);
            off += c.byteLength;
          }
          return new ReadableStream<Uint8Array>({
            start(controller) {
              if (merged.byteLength >= 7) {
                controller.enqueue(merged.subarray(0, 2));
                controller.enqueue(merged.subarray(2, 7));
                controller.enqueue(merged.subarray(7));
              } else if (merged.byteLength > 0) {
                controller.enqueue(merged);
              }
              controller.close();
            },
          });
        },
      },
    };

    const writer = createWorldAgentRuntime(
      {
        model: createScriptedModel(["Turn 1 reply.", "Turn 2 reply."]).model,
        modelContextWindowTokens: 128_000,
        name: "framed-stream",
      },
      { encryption: { key }, world },
    );
    await writer.deliver("sess-framed", { message: "First" });
    await writer.deliver("sess-framed", { message: "Second" });
    await writer.end("sess-framed");

    const readerRt = createWorldAgentRuntime(
      {
        model: createScriptedModel([]).model,
        modelContextWindowTokens: 128_000,
        name: "framed-stream",
      },
      { encryption: { key }, world: rechunkedWorld },
    );
    const received: string[] = [];
    for await (const entry of readerRt.lines("sess-framed", { follow: true })) {
      if ("facts" in entry.line) {
        for (const fact of entry.line.facts)
          received.push((fact as { readonly type: string }).type);
      }
    }
    expect(received.filter((t) => t === "turn.settled")).toHaveLength(2);
    expect(received).toContain("session.ended");
  });

  it("handles missing desc snapshots via asc probe, emits run_started, stores chunks in world streams, and passes queueConsumerGroup", async () => {
    const { world } = createSimulatedWorld({ now: () => Date.now(), queueHold: true });
    const listCalls: Array<{
      readonly sortOrder: string;
      readonly resolveData: string;
      readonly specVersion?: number;
    }> = [];
    const createdEvents: Array<{ readonly eventType: string; readonly inBand?: boolean }> = [];
    const holdOpts: unknown[] = [];
    let droppedDescSnapshot = false;

    const baseWorld: WorldPort = world;
    const strictWorld: WorldPort = {
      ...baseWorld,
      events: {
        async create(runId, data, params) {
          if (params?.inBand === false) {
            throw new Error("Spec 10 world rejects inBand: false");
          }
          createdEvents.push({ eventType: data.eventType, inBand: params?.inBand });
          return await baseWorld.events.create(runId, data, params);
        },
        async list(params) {
          listCalls.push({
            resolveData: params.resolveData,
            sortOrder: params.pagination.sortOrder,
            specVersion: params.specVersion,
          });
          const page = await baseWorld.events.list(params);
          if (params.pagination.sortOrder === "desc") {
            droppedDescSnapshot = true;
            return { cursor: page.cursor, data: page.data, hasMore: page.hasMore };
          }
          return page;
        },
      },
      async queue(queueName, message, opts) {
        holdOpts.push(opts?.experimental_hold);
        return await baseWorld.queue(queueName, message, opts);
      },
    };

    const rt1 = createWorldAgentRuntime(
      {
        model: createScriptedModel(["Turn 1 ok."]).model,
        modelContextWindowTokens: 128_000,
        name: "strict-v5",
      },
      { queueConsumerGroup: "app_Sapi_Sagent_Squeue_Sroute_Dts", world: strictWorld },
    );
    const res1 = await rt1.deliver("sess-strict-v5", { message: "Hello v5" });
    expect(res1.settledTurn?.output).toBe("Turn 1 ok.");
    expect(createdEvents.map((e) => e.eventType)).toContain("run_created");
    expect(createdEvents.map((e) => e.eventType)).toContain("run_started");
    expect(holdOpts).toContainEqual({ consumerGroup: "app_Sapi_Sagent_Squeue_Sroute_Dts" });

    const rt2 = createWorldAgentRuntime(
      {
        model: createScriptedModel(["Turn 2 ok."]).model,
        modelContextWindowTokens: 128_000,
        name: "strict-v5",
      },
      { queueConsumerGroup: "app_Sapi_Sagent_Squeue_Sroute_Dts", world: strictWorld },
    );
    const res2 = await rt2.deliver("sess-strict-v5", { message: "Second turn" });
    expect(res2.settledTurn?.output).toBe("Turn 2 ok.");
    expect(droppedDescSnapshot).toBe(true);
    expect(listCalls.every((c) => c.specVersion !== undefined)).toBe(true);
    expect(listCalls.some((c) => c.sortOrder === "asc" && c.resolveData === "none")).toBe(true);
  });

  it("scopes scanDueAlarms to the runtime's agentKey when multiple keyed agents share a World", async () => {
    let clock = 10_000;
    const { world } = createSimulatedWorld({ now: () => clock });
    const sleepA = createDurableSleepTool();
    const sleepB = createDurableSleepTool();

    const rtA = createWorldAgentRuntime(
      {
        model: createScriptedModel([
          { toolCall: { id: "c-a", input: { ms: 5_000 }, name: "durable_sleep" } },
          "A resumed",
        ]).model,
        modelContextWindowTokens: 128_000,
        name: "agent-a",
        tools: { durable_sleep: sleepA.tool },
      },
      {
        agentKey: "agent-key-a",
        continuations: [
          createResumableToolDriver({ durable_sleep: sleepA.spec }, { now: () => clock }),
        ],
        now: () => clock,
        world,
      },
    );
    const rtB = createWorldAgentRuntime(
      {
        model: createScriptedModel([
          { toolCall: { id: "c-b", input: { ms: 5_000 }, name: "durable_sleep" } },
          "B resumed",
        ]).model,
        modelContextWindowTokens: 128_000,
        name: "agent-b",
        tools: { durable_sleep: sleepB.tool },
      },
      {
        agentKey: "agent-key-b",
        continuations: [
          createResumableToolDriver({ durable_sleep: sleepB.spec }, { now: () => clock }),
        ],
        now: () => clock,
        world,
      },
    );

    await rtA.deliver("sess-a", { message: "sleep A" });
    await rtB.deliver("sess-b", { message: "sleep B" });

    const sleepUnkeyed = createDurableSleepTool();
    const rtUnkeyed = createWorldAgentRuntime(
      {
        model: createScriptedModel([
          { toolCall: { id: "c-u", input: { ms: 5_000 }, name: "durable_sleep" } },
          "U resumed",
        ]).model,
        modelContextWindowTokens: 128_000,
        name: "agent-unkeyed",
        tools: { durable_sleep: sleepUnkeyed.tool },
      },
      {
        continuations: [
          createResumableToolDriver({ durable_sleep: sleepUnkeyed.spec }, { now: () => clock }),
        ],
        now: () => clock,
        world,
      },
    );
    await rtUnkeyed.deliver("sess-u", { message: "sleep U" });

    clock += 10_000;
    expect(await rtA.scanDueAlarms(clock)).toEqual(["sess-a"]);
    expect(await rtB.scanDueAlarms(clock)).toEqual(["sess-b"]);
    expect(await rtUnkeyed.scanDueAlarms(clock)).toEqual(["sess-u"]);
  });

  it("avoids redundant events.list and hooks.getByToken RPCs on cold Turn 1 delivery.stream()", async () => {
    const { world } = createSimulatedWorld({ now: () => Date.now() });
    let eventsListCalls = 0;
    let hooksGetByTokenCalls = 0;
    const countedWorld = {
      ...world,
      events: {
        ...world.events,
        list: (...args: Parameters<typeof world.events.list>) => {
          eventsListCalls += 1;
          return world.events.list(...args);
        },
      },
      hooks: {
        ...world.hooks,
        getByToken: (...args: Parameters<typeof world.hooks.getByToken>) => {
          hooksGetByTokenCalls += 1;
          return world.hooks.getByToken(...args);
        },
      },
    };
    const rt = createAgent(
      {
        instructions: "Echo.",
        model: createScriptedModel(["Fast reply."]).model,
        modelContextWindowTokens: 128_000,
      },
      { storage: vercel({ world: countedWorld }) },
    );
    try {
      const delivery = await rt.session("s-world-cold-rpc").send("Hi");
      const seen: string[] = [];
      for await (const event of delivery.stream()) seen.push(event.type);
      expect(seen).toContain("delivery.admitted");
      expect(seen).toContain("turn.settled");
      expect(eventsListCalls).toBe(0);
      expect(hooksGetByTokenCalls).toBe(1);
    } finally {
      await rt.close();
    }
  });

  it("uses world.createRunId, writes history chunks without getChunks probes, and keeps 100-turn checkpoints compact", async () => {
    const { world } = createSimulatedWorld({ now: () => Date.now() });
    let createRunIdCalls = 0;
    let chunkProbeCalls = 0;
    let maxCheckpointBytes = 0;
    const baseWorld: WorldPort = world;
    const spiedWorld: WorldPort = {
      ...baseWorld,
      createRunId() {
        createRunIdCalls += 1;
        return `01JTESTREGION000000000000${String(createRunIdCalls)}`;
      },
      events: {
        ...baseWorld.events,
        async create(runId, data, params) {
          if (data.eventType === "step_started" && data.eventData.stepName === "eve.checkpoint") {
            maxCheckpointBytes = Math.max(maxCheckpointBytes, data.eventData.input.byteLength);
          }
          return await baseWorld.events.create(runId, data, params);
        },
      },
      streams: {
        ...baseWorld.streams,
        async getChunks(runId, name, opts) {
          if (name.includes("_c_")) chunkProbeCalls += 1;
          return await baseWorld.streams.getChunks(runId, name, opts);
        },
      },
    };

    const rt = createWorldAgentRuntime(
      {
        model: createScriptedModel(() => "ok").model,
        modelContextWindowTokens: 128_000,
        name: "chunk-compact",
      },
      { world: spiedWorld },
    );

    for (let turn = 1; turn <= 100; turn += 1) {
      const res = await rt.deliver("sess-100", { message: `m${turn}` });
      expect(res.settledTurn?.output).toBe("ok");
    }

    expect(createRunIdCalls).toBe(1);
    expect(await rt.runIdOf("sess-100")).toBe("wrun_01JTESTREGION0000000000001");
    expect(chunkProbeCalls).toBe(0);
    expect(maxCheckpointBytes).toBeGreaterThan(0);
    expect(maxCheckpointBytes).toBeLessThan(64 * 1024);
    const history = await rt.history("sess-100");
    expect(history).toHaveLength(200);
  });

  it("overlaps Step 2 events.create with Step 1 streams.writeMulti and preserves all streamed facts", async () => {
    const { world } = createSimulatedWorld({ now: () => Date.now() });
    const baseWorld: WorldPort = world;
    let step1WriteBlocked = false;
    let step2CommitDuringStep1Write = false;
    const unblockStep1Write = Promise.withResolvers<void>();

    const spiedWorld: WorldPort = {
      ...baseWorld,
      events: {
        ...baseWorld.events,
        async create(runId, data, params) {
          if (step1WriteBlocked && data.eventType === "step_started") {
            step2CommitDuringStep1Write = true;
            unblockStep1Write.resolve();
          }
          return await baseWorld.events.create(runId, data, params);
        },
      },
      streams: {
        ...baseWorld.streams,
        async writeMulti(runId, name, chunks) {
          const decoded = chunks.map((chunk) => new TextDecoder().decode(chunk.subarray(4)));
          if (decoded.some((line) => line.includes('"call.settled"'))) {
            step1WriteBlocked = true;
            await unblockStep1Write.promise;
            step1WriteBlocked = false;
          }
          return await baseWorld.streams.writeMulti!(runId, name, chunks);
        },
      },
    };

    let step = 0;
    const rt = createWorldAgentRuntime(
      {
        model: createScriptedModel(() => {
          step += 1;
          return step === 1
            ? { toolCall: { id: "echo-1", input: { text: "ping" }, name: "echo" } }
            : "pong";
        }).model,
        modelContextWindowTokens: 128_000,
        name: "overlap-w2",
        tools: {
          echo: defineTool({
            description: "Echo.",
            execute: async ({ text }) => text,
            inputSchema: z.object({ text: z.string() }),
          }),
        },
      },
      { world: spiedWorld },
    );

    const res = await rt.deliver("sess-w2-overlap", { message: "go" });
    expect(res.settledTurn?.output).toBe("pong");
    expect(step2CommitDuringStep1Write).toBe(true);
    const factTypes: string[] = [];
    for await (const entry of rt.lines("sess-w2-overlap", { follow: false })) {
      if ("facts" in entry.line) {
        for (const fact of entry.line.facts) {
          factTypes.push((fact as { readonly type: string }).type);
        }
      }
    }
    expect(factTypes).toContain("call.requested");
    expect(factTypes).toContain("call.settled");
    expect(factTypes).toContain("turn.settled");
  });

  it("overlaps queue hold on warm turns, rolls back pendingInputs on enqueue failure, and skips speculative enqueue for unverified cross-agentKey callers", async () => {
    const { queued, world } = createSimulatedWorld({ now: () => Date.now(), queueHold: true });
    const baseWorld: WorldPort = world;

    let armOverlap = false;
    const eventsEntered = Promise.withResolvers<void>();
    const queueEntered = Promise.withResolvers<void>();
    let overlapped = false;
    let failQueue = false;
    let queueCalls = 0;
    const idempotencyKeys: string[] = [];

    const gatedWorld: WorldPort = {
      ...baseWorld,
      events: {
        ...baseWorld.events,
        async create(runId, data, params) {
          if (armOverlap && data.eventType === "step_started") {
            armOverlap = false;
            eventsEntered.resolve();
            await queueEntered.promise;
            overlapped = true;
          }
          return await baseWorld.events.create(runId, data, params);
        },
      },
      async queue(topic, message, opts) {
        queueCalls += 1;
        if (opts?.idempotencyKey !== undefined) idempotencyKeys.push(opts.idempotencyKey);
        if (queueCalls === 2) {
          queueEntered.resolve();
          await eventsEntered.promise;
        }
        if (failQueue) throw new Error("queue unavailable");
        return await baseWorld.queue(topic, message, opts);
      },
    };

    let modelCalls = 0;
    const rt = createWorldAgentRuntime(
      {
        model: createScriptedModel(() => {
          modelCalls += 1;
          return `Turn ${modelCalls}`;
        }).model,
        modelContextWindowTokens: 128_000,
        name: "overlap-hold",
      },
      { agentKey: "agent-a", world: gatedWorld },
    );

    const r1 = await rt.deliver("sess-hold-overlap", { message: "first" });
    expect(r1.settledTurn?.output).toBe("Turn 1");

    armOverlap = true;
    const r2 = await rt.deliver("sess-hold-overlap", { message: "second" });
    expect(r2.settledTurn?.output).toBe("Turn 2");
    expect(overlapped).toBe(true);
    expect(queued).toHaveLength(0);

    failQueue = true;
    let acceptedOnFailure = false;
    await expect(
      rt.deliver(
        "sess-hold-overlap",
        { message: "third" },
        {
          onAccepted: () => {
            acceptedOnFailure = true;
          },
        },
      ),
    ).rejects.toThrow("queue unavailable");
    expect(acceptedOnFailure).toBe(false);
    expect((await rt.getRecord("sess-hold-overlap"))?.pendingInputs).toEqual([]);

    failQueue = false;
    const r3 = await rt.deliver("sess-hold-overlap", { message: "third" });
    expect(r3.settledTurn?.output).toBe("Turn 3");
    expect(modelCalls).toBe(3);
    expect(idempotencyKeys).toHaveLength(6);
    expect(idempotencyKeys[2]).toBe(idempotencyKeys[3]);
    expect(idempotencyKeys[3]).toBe(idempotencyKeys[4]);
    expect(idempotencyKeys[5]).not.toBe(idempotencyKeys[2]);
    expect(queued).toHaveLength(0);

    const queueCallsBeforeIntrude = queueCalls;
    const wrongAgent = createWorldAgentRuntime(
      {
        model: createScriptedModel(["nope"]).model,
        modelContextWindowTokens: 128_000,
        name: "other",
      },
      { agentKey: "agent-b", world: gatedWorld },
    );
    await expect(wrongAgent.deliver("sess-hold-overlap", { message: "intrude" })).rejects.toThrow(
      /different agentKey/,
    );
    expect(queueCalls).toBe(queueCallsBeforeIntrude);
    expect(queued).toHaveLength(0);
  });

  it("falls back cleanly to durable readStream without dropping lines when a slow consumer falls behind LocalLineFeed", async () => {
    const { world } = createSimulatedWorld({ now: () => Date.now() });
    let turnNumber = 0;
    const rt = createWorldAgentRuntime(
      {
        model: createScriptedModel(() => {
          turnNumber += 1;
          return `reply-${turnNumber}`;
        }).model,
        modelContextWindowTokens: 128_000,
        name: "slow-consumer",
      },
      { world },
    );

    await rt.deliver("sess-slow-feed", { message: "t0" });
    const abort = new AbortController();
    const iterator = rt
      .lines("sess-slow-feed", { follow: true, signal: abort.signal, startIndex: 0 })
      [Symbol.asyncIterator]();
    const first = await iterator.next();
    expect(first.done).toBe(false);
    expect(first.value?.seq).toBe(0);

    for (let i = 1; i <= 80; i += 1) {
      await rt.deliver("sess-slow-feed", { message: `t${i}` });
    }
    const totalExpected = (await rt.getRecord("sess-slow-feed"))!.nextLineSeq!;
    expect(totalExpected).toBeGreaterThan(140);

    const seenSeqs: number[] = [first.value!.seq];
    while (seenSeqs.length < totalExpected) {
      const next = await iterator.next();
      expect(next.done).toBe(false);
      seenSeqs.push(next.value!.seq);
    }
    abort.abort();
    await iterator.return?.();

    const replaySeqs: number[] = [];
    for await (const entry of rt.lines("sess-slow-feed", { follow: false })) {
      replaySeqs.push(entry.seq);
    }
    expect(seenSeqs).toEqual(replaySeqs);
  });

  it("switches a driving-worker live reader to the fenced World stream on uncommitted liveProgress deltas across takeover", async () => {
    let clock = 10_000;
    const { world } = createSimulatedWorld({ now: () => clock });
    const baseWorld: WorldPort = world;
    const firstDeltaWritten = Promise.withResolvers<void>();
    const deltaWriteEntered = Promise.withResolvers<void>();
    const releaseDeltaWrite = Promise.withResolvers<void>();
    const continueModelA = Promise.withResolvers<void>();
    let blockedDelta = false;

    const gatedWorld: WorldPort = {
      ...baseWorld,
      streams: {
        ...baseWorld.streams,
        async writeMulti(runId, name, chunks) {
          const decoded = chunks.map((chunk) => new TextDecoder().decode(chunk.subarray(4)));
          if (!blockedDelta && decoded.some((line) => line.includes("ZOMBIE-DELTA"))) {
            blockedDelta = true;
            deltaWriteEntered.resolve();
            await releaseDeltaWrite.promise;
          }
          const result = await baseWorld.streams.writeMulti!(runId, name, chunks);
          if (decoded.some((line) => line.includes("first "))) {
            firstDeltaWritten.resolve();
          }
          return result;
        },
      },
    };

    const rtA = createWorldAgentRuntime(
      {
        model: new MockLanguageModelV3({
          doStream: async () => ({
            stream: new ReadableStream<LanguageModelV3StreamPart>({
              async start(controller) {
                controller.enqueue({ type: "stream-start", warnings: [] });
                controller.enqueue({ id: "t1", type: "text-start" });
                controller.enqueue({ delta: "first ", id: "t1", type: "text-delta" });
                await firstDeltaWritten.promise;
                controller.enqueue({ delta: "ZOMBIE-DELTA", id: "t1", type: "text-delta" });
                await continueModelA.promise;
                controller.enqueue({ id: "t1", type: "text-end" });
                controller.enqueue({
                  finishReason: { raw: "stop", unified: "stop" },
                  type: "finish",
                  usage: {
                    inputTokens: {
                      cacheRead: 0,
                      cacheWrite: 0,
                      noCache: 1,
                      total: 1,
                    },
                    outputTokens: { reasoning: 0, text: 1, total: 1 },
                  },
                });
                controller.close();
              },
            }),
          }),
        }),
        modelContextWindowTokens: 128_000,
        name: "live-takeover",
      },
      { liveProgress: true, now: () => clock, world: gatedWorld },
    );

    const aAccepted = Promise.withResolvers<void>();
    const deliveryA = rtA
      .deliver("sess-live-takeover", { message: "go" }, { onAccepted: () => aAccepted.resolve() })
      .catch(() => undefined);
    await aAccepted.promise;

    const readerAbort = new AbortController();
    const readerSeen: string[] = [];
    const readerSettled = Promise.withResolvers<void>();
    const liveRead = (async () => {
      for await (const entry of rtA.lines("sess-live-takeover", {
        follow: true,
        signal: readerAbort.signal,
        startIndex: 0,
      })) {
        const raw = JSON.stringify(entry.line);
        readerSeen.push(raw);
        if (
          raw.includes('"delivery.settled"') &&
          readerSeen.some((seen) => seen.includes("B-settled"))
        ) {
          readerSettled.resolve();
          readerAbort.abort();
        }
      }
    })();

    await deltaWriteEntered.promise;
    clock += 60_000;
    const rtB = createWorldAgentRuntime(
      {
        model: createScriptedModel(["B-settled"]).model,
        modelContextWindowTokens: 128_000,
        name: "live-takeover",
      },
      { liveProgress: true, now: () => clock, world: gatedWorld },
    );
    const resB = await rtB.deliver("sess-live-takeover", { message: "follow-up" });
    expect(resB.settledTurn?.output).toBe("B-settled");

    releaseDeltaWrite.resolve();
    continueModelA.resolve();
    await deliveryA;
    await readerSettled.promise;
    await liveRead;

    expect(readerSeen.join("\n")).toContain("B-settled");
    expect(readerSeen.join("\n")).not.toContain("ZOMBIE-DELTA");
  });

  it("seeks readStream from fenced streamSeek, rejects post-takeover zombies, and ignores unfenced split-brain confirmations", async () => {
    let clock = 10_000;
    const { world } = createSimulatedWorld({ now: () => clock });
    const baseWorld: WorldPort = world;
    const getStartIndices: number[] = [];
    let injectZombiesAfterMark = false;
    let holdWorkerAWrite: PromiseWithResolvers<void> | undefined;
    let workerAWriteEntered: PromiseWithResolvers<void> | undefined;
    let holdNextStreamWrite = false;

    const spiedWorld: WorldPort = {
      ...baseWorld,
      streams: {
        ...baseWorld.streams,
        async get(runId, name, startIndex) {
          getStartIndices.push(startIndex ?? 0);
          return await baseWorld.streams.get(runId, name, startIndex);
        },
        async writeMulti(runId, name, chunks) {
          if (holdNextStreamWrite && name.endsWith("_eve")) {
            holdNextStreamWrite = false;
            workerAWriteEntered?.resolve();
            await holdWorkerAWrite?.promise;
          }
          await baseWorld.streams.writeMulti!(runId, name, chunks);
          if (injectZombiesAfterMark && name.endsWith("_eve") && chunks.length === 1) {
            const raw = new TextDecoder().decode(chunks[0]!.subarray(4));
            if (raw.startsWith("M ")) {
              injectZombiesAfterMark = false;
              const encode = (text: string) => {
                const payload = new TextEncoder().encode(text);
                const out = new Uint8Array(4 + payload.byteLength);
                new DataView(out.buffer).setUint32(0, payload.byteLength, false);
                out.set(payload, 4);
                return out;
              };
              const z1 = JSON.stringify({
                at: new Date(clock).toISOString(),
                facts: [{ data: { text: "ZOMBIE-1" }, type: "content.completed" }],
              });
              const z2 = JSON.stringify({
                at: new Date(clock).toISOString(),
                facts: [{ data: { text: "ZOMBIE-2" }, type: "content.completed" }],
              });
              await baseWorld.streams.writeMulti!(runId, name, [
                encode(`2 1 ${z1}`),
                encode(`3 1 ${z2}`),
              ]);
            }
          }
        },
      },
    };

    const rtA = createWorldAgentRuntime(
      {
        model: createScriptedModel(["Turn 1", "Turn 2", "Turn 3"]).model,
        modelContextWindowTokens: 128_000,
        name: "seek-agent",
      },
      { now: () => clock, world: spiedWorld },
    );

    await rtA.deliver("sess-seek", { message: "t1" });
    await rtA.deliver("sess-seek", { message: "t2" });
    const recordAfterT2 = await rtA.getRecord("sess-seek");
    expect(recordAfterT2?.streamSeek).toBeDefined();
    expect(recordAfterT2!.streamSeek!.seq).toBeGreaterThan(0);
    expect(recordAfterT2!.streamSeek!.chunkIndex).toBeGreaterThan(0);

    const readerRt = createWorldAgentRuntime(
      {
        model: createScriptedModel([]).model,
        modelContextWindowTokens: 128_000,
        name: "seek-agent",
      },
      { now: () => clock, world: spiedWorld },
    );

    const tailAbort = new AbortController();
    const tailLines: number[] = [];
    const readingTail = (async () => {
      for await (const entry of readerRt.lines("sess-seek", {
        follow: true,
        signal: tailAbort.signal,
        startIndex: recordAfterT2!.streamSeek!.seq,
      })) {
        tailLines.push(entry.seq);
        if (entry.seq >= (recordAfterT2!.nextLineSeq ?? 0) - 1) tailAbort.abort();
      }
    })();
    await readingTail;
    expect(getStartIndices.at(-1)).toBe(recordAfterT2!.streamSeek!.chunkIndex);
    expect(tailLines[0]).toBe(recordAfterT2!.streamSeek!.seq);

    const fullAbort = new AbortController();
    const readingFull = (async () => {
      for await (const entry of readerRt.lines("sess-seek", {
        follow: true,
        signal: fullAbort.signal,
        startIndex: 0,
      })) {
        if (entry.seq >= 0) fullAbort.abort();
      }
    })();
    await readingFull;
    expect(getStartIndices.at(-1)).toBe(0);

    holdWorkerAWrite = Promise.withResolvers<void>();
    workerAWriteEntered = Promise.withResolvers<void>();
    holdNextStreamWrite = true;
    const stalledDelivery = rtA
      .deliver("sess-seek-zombie", { message: "a1" })
      .catch(() => undefined);
    await workerAWriteEntered.promise;

    clock += 60_000;
    injectZombiesAfterMark = true;
    const rtB = createWorldAgentRuntime(
      {
        model: createScriptedModel(["B-authoritative"]).model,
        modelContextWindowTokens: 128_000,
        name: "seek-agent",
      },
      { now: () => clock, world: spiedWorld },
    );
    const bRes = await rtB.deliver("sess-seek-zombie", { message: "b2" });
    expect(bRes.settledTurn?.output).toBe("B-authoritative");

    holdWorkerAWrite.resolve();
    await stalledDelivery;

    const rtBRecord = (await rtB.getRecord("sess-seek-zombie"))!;
    const expectedCount = rtBRecord.nextLineSeq!;
    expect(rtBRecord.streamSeek).toBeDefined();
    expect(rtBRecord.streamSeek!.chunkIndex).toBeGreaterThan(0);

    const verifyAbort = new AbortController();
    const seenJson: string[] = [];
    for await (const entry of rtA.lines("sess-seek-zombie", {
      follow: true,
      signal: verifyAbort.signal,
      startIndex: 0,
    })) {
      seenJson.push(JSON.stringify(entry.line));
      if (entry.seq >= expectedCount - 1) verifyAbort.abort();
    }
    expect(seenJson.join("\n")).not.toContain("ZOMBIE-1");
    expect(seenJson.join("\n")).not.toContain("ZOMBIE-2");
    expect(seenJson.join("\n")).toContain("B-authoritative");

    const seekStart = rtBRecord.streamSeek!.seq;
    const seekedAbort = new AbortController();
    const seekedJson: string[] = [];
    const coldReader = createWorldAgentRuntime(
      {
        model: createScriptedModel([]).model,
        modelContextWindowTokens: 128_000,
        name: "seek-agent",
      },
      { now: () => clock, world: spiedWorld },
    );
    for await (const entry of coldReader.lines("sess-seek-zombie", {
      follow: true,
      signal: seekedAbort.signal,
      startIndex: seekStart,
    })) {
      seekedJson.push(JSON.stringify(entry.line));
      if (entry.seq >= expectedCount - 1) seekedAbort.abort();
    }
    expect(getStartIndices.at(-1)).toBe(rtBRecord.streamSeek!.chunkIndex);
    expect(seekedJson.join("\n")).not.toContain("ZOMBIE-1");
    expect(seekedJson.join("\n")).not.toContain("ZOMBIE-2");
    expect(seekedJson.join("\n")).toContain("B-authoritative");
  });

  it("preserves active turns and child tasks on mismatched or null target-turn cancel and cancels on a matching target", async () => {
    const { world } = createSimulatedWorld({ now: () => Date.now() });
    const hold = () => {
      const started = Promise.withResolvers<AbortSignal | undefined>();
      const release = Promise.withResolvers<void>();
      const tool = defineTool({
        description: "Wait for cancellation.",
        inputSchema: z.object({}),
        execute: async (_input, ctx) => {
          ctx.abortSignal?.addEventListener("abort", () => release.resolve(), { once: true });
          started.resolve(ctx.abortSignal);
          await release.promise;
          return { ok: true };
        },
      });
      return { tool, started: started.promise, release: release.resolve };
    };
    const child = hold();
    const parent = hold();
    const rt = createAgent(
      {
        instructions: "Run background child and wait.",
        model: createScriptedModel([
          {
            toolCall: {
              id: "bg-1",
              input: { background: true, prompt: "Run child" },
              name: "worker",
            },
          },
          { toolCall: { id: "hold-1", input: {}, name: "hold" } },
          "Parent finished.",
        ]).model,
        modelContextWindowTokens: 128_000,
        subagents: {
          worker: {
            instructions: "Hold in background.",
            model: createScriptedModel([
              { toolCall: { id: "child-hold", input: {}, name: "child_hold" } },
              "Child finished.",
            ]).model,
            modelContextWindowTokens: 128_000,
            tools: { child_hold: child.tool },
          },
        },
        tools: { hold: parent.tool },
      },
      { storage: vercel({ world }) },
    );
    const session = rt.session("sess-world-target-cancel");
    const delivery = await session.send("Start");
    try {
      const [parentSignal, childSignal] = await Promise.all([parent.started, child.started]);

      await (await session.cancel({ turnId: "never-existed" })).result();
      await (await session.cancel({ turnId: null })).result();
      expect(parentSignal?.aborted).toBe(false);
      expect(childSignal?.aborted).toBe(false);

      await (await session.cancel({ turnId: "turn_0" })).result();
      const result = await delivery.result();
      expect(parentSignal?.aborted).toBe(true);
      expect(childSignal?.aborted).toBe(true);
      expect(result.status).toBe("cancelled");
    } finally {
      parent.release();
      child.release();
      await delivery.result().catch(() => undefined);
      await rt.close();
    }
  });

  it("waits for released slice observers to finish before starting the next turn", async () => {
    const { world } = createSimulatedWorld({ now: () => Date.now() });
    const order: string[] = [];
    const firstObserverEntered = Promise.withResolvers<void>();
    const releaseFirstObserver = Promise.withResolvers<void>();
    let firstReleased = false;
    const actor = createWorldAgentRuntime(
      {
        model: createScriptedModel(["First reply.", "Second reply."]).model,
        modelContextWindowTokens: 128_000,
        name: "world-observer-order",
      },
      {
        onEvent: async (_sessionId, publication) => {
          if (!Array.isArray(publication)) return;
          const settled = publication.find((event) => event.type === "turn.settled");
          if (settled === undefined) return;
          const turnId = settled.data.turnId;
          order.push(`observer-start:${turnId}`);
          if (turnId === "turn_0" && !firstReleased) {
            firstReleased = true;
            firstObserverEntered.resolve();
            await releaseFirstObserver.promise;
          }
          order.push(`observer-end:${turnId}`);
        },
        world,
      },
    );

    const first = actor.deliver("sess-observer-order", { message: "turn 1" });
    await firstObserverEntered.promise;
    const second = actor.deliver("sess-observer-order", { message: "turn 2" });
    await new Promise((r) => setTimeout(r, 25));
    expect(order).toEqual(["observer-start:turn_0"]);
    releaseFirstObserver.resolve();
    await Promise.all([first, second]);
    expect(order).toEqual([
      "observer-start:turn_0",
      "observer-end:turn_0",
      "observer-start:turn_1",
      "observer-end:turn_1",
    ]);
  });

  it("enqueues a post-commit backstop when a speculative queue hold is declined before acquisition commits", async () => {
    const { world } = createSimulatedWorld({ now: () => Date.now() });
    const enqueued: Array<{
      readonly body: unknown;
      readonly opts?: { readonly delaySeconds?: number; readonly idempotencyKey?: string };
    }> = [];
    let releaseAcquireGate: (() => void) | undefined;
    const acquireGate = new Promise<void>((resolve) => {
      releaseAcquireGate = resolve;
    });
    let delayedCreate = false;
    let speculativeConsumerAcked = false;
    let actorRef!: ReturnType<typeof createWorldActorRuntime>;
    const baseEventsCreate = world.events.create.bind(
      world.events,
    ) as WorldPort["events"]["create"];
    const baseQueue = world.queue.bind(world) as WorldPort["queue"];
    const wrappedWorld: WorldPort = {
      ...world,
      capabilities: { ...world.capabilities, experimental_queueHold: true },
      events: {
        ...world.events,
        async create(runId, data, params) {
          if (!delayedCreate && data.eventType === "step_started") {
            delayedCreate = true;
            await acquireGate;
          }
          return baseEventsCreate(runId, data, params);
        },
      },
      queue: async (queueName, message, opts) => {
        const wake =
          typeof message === "object" &&
          message !== null &&
          "input" in message &&
          typeof message.input === "object" &&
          message.input !== null &&
          "reason" in message.input
            ? (message.input as { readonly reason: string })
            : undefined;
        enqueued.push({ body: wake ?? message, opts });
        if (wake?.reason === "drive" && !speculativeConsumerAcked) {
          speculativeConsumerAcked = true;
          const consumerResult = await actorRef.handleQueueMessage(message);
          expect(consumerResult).toBeUndefined();
          releaseAcquireGate?.();
          return {
            experimental_hold: { status: "declined" } as never,
            messageId: "msg-declined",
          };
        }
        return baseQueue(queueName, message, opts);
      },
    };
    const core = createCoreAgent({
      model: createScriptedModel(["Done."]).model,
      modelContextWindowTokens: 128_000,
      name: "world-declined-hold",
    });
    actorRef = createWorldActorRuntime({
      ...core,
      leaseMs: 1_000,
      world: wrappedWorld,
    });

    const result = await actorRef.deliver("sess-declined-hold", { message: "hello" });
    expect(result.settledTurn?.output).toBe("Done.");
    expect(speculativeConsumerAcked).toBe(true);
    expect(
      enqueued.some(
        (entry) =>
          typeof entry.body === "object" &&
          entry.body !== null &&
          "reason" in entry.body &&
          entry.body.reason === "backstop" &&
          (entry.opts?.delaySeconds ?? 0) >= 1,
      ),
    ).toBe(true);
  });

  it("keeps renewing the World lease heartbeat while a slow channel dispatch callback runs", async () => {
    const { world } = createSimulatedWorld({ now: () => Date.now() });
    let dispatches = 0;
    let recoverCalls = 0;
    const channelStarted = Promise.withResolvers<void>();
    const releaseChannel = Promise.withResolvers<void>();
    const channelHost: NonNullable<Parameters<typeof createWorldActorRuntime>[0]["channelHost"]> = {
      dispatchCommitted: async ({ binding, throughSeq }) => {
        dispatches += 1;
        if (dispatches === 1) {
          channelStarted.resolve();
          await releaseChannel.promise;
        }
        return { ...binding, dispatchedSeq: Math.max(binding.dispatchedSeq, throughSeq) };
      },
      dispatchProgress: async () => undefined,
      recover: async ({ binding, nextLineSeq }) => {
        recoverCalls += 1;
        return { ...binding, dispatchedSeq: Math.max(binding.dispatchedSeq, nextLineSeq - 1) };
      },
    };
    const makeWorker = (ownerId: string) => {
      const core = createCoreAgent({
        model: createScriptedModel(["Channel reply."]).model,
        modelContextWindowTokens: 128_000,
        name: "world-channel-heartbeat",
      });
      return createWorldActorRuntime({
        ...core,
        channelHost,
        leaseMs: 90,
        ownerId,
        world,
      });
    };
    const workerA = makeWorker("owner-a");
    const workerB = makeWorker("owner-b");

    const delivering = workerA.deliver(
      "sess-channel-hb",
      { message: "hi" },
      {
        channelMeta: { channelKey: "chat" },
      },
    );
    await channelStarted.promise;
    await new Promise((r) => setTimeout(r, 180));
    const takeoverAttempt = await workerB.handleQueueMessage({
      input: {
        eve: 1,
        reason: "backstop",
        sessionId: "sess-channel-hb",
      },
    });
    expect(takeoverAttempt).toEqual(
      expect.objectContaining({ timeoutSeconds: expect.any(Number) }),
    );
    expect(dispatches).toBe(1);
    expect(recoverCalls).toBe(0);
    releaseChannel.resolve();
    const settled = await delivering;
    expect(settled.settledTurn?.output).toBe("Channel reply.");
    expect(recoverCalls).toBe(0);
  });

  it("reports running status when a detached delivery joins an active local drive", async () => {
    const firstTurnStarted = Promise.withResolvers<void>();
    const releaseFirstTurn = Promise.withResolvers<void>();
    let call = 0;
    const { world } = createSimulatedWorld({ now: () => Date.now() });
    const core = createCoreAgent({
      defaultTools: false,
      model: createScriptedModel(async () => {
        call += 1;
        if (call === 1) {
          firstTurnStarted.resolve();
          await releaseFirstTurn.promise;
          return "First reply.";
        }
        return "Second reply.";
      }).model,
      modelContextWindowTokens: 128_000,
      name: "world-detached-running-status",
    });
    const rt = createWorldActorRuntime({ ...core, world });

    const first = rt.deliver("sess-detached-running", { message: "first" });
    await firstTurnStarted.promise;

    const detached = await rt.deliver(
      "sess-detached-running",
      { message: "second", turnPolicy: "queue" },
      { detached: true },
    );
    expect(detached.status).toBe("running");

    releaseFirstTurn.resolve();
    const firstSettled = await first;
    expect(firstSettled.settledTurn?.output).toBe("First reply.");
  });

  it("passes run deploymentId to getEncryptionKeyForRun on create and cross-deployment reopen, while supporting 1-arg user getKey", async () => {
    const { world } = createSimulatedWorld({ now: () => Date.now() });
    const baseWorld: WorldPort = world;
    const storedDeployments = new Map<string, string>();
    const keyCalls: Array<{ readonly runId: string; readonly deploymentId?: string }> = [];

    const deriveDeploymentKey = (runId: string, deploymentId: string): Uint8Array => {
      const seed = `${deploymentId}:${runId}`;
      const bytes = new Uint8Array(32);
      for (let i = 0; i < 32; i += 1) bytes[i] = seed.charCodeAt(i % seed.length) ^ (i * 17);
      return bytes;
    };

    const makeDeploymentWorld = (currentDeploymentId: string): WorldPort => ({
      ...baseWorld,
      events: {
        ...baseWorld.events,
        async create(runId, data, params) {
          if (data.eventType === "run_created") {
            storedDeployments.set(runId, data.eventData.deploymentId);
          }
          return baseWorld.events.create(runId, data, params);
        },
      },
      getDeploymentId: async () => currentDeploymentId,
      getEncryptionKeyForRun: async (runId, context) => {
        const effective = context?.deploymentId ?? currentDeploymentId;
        keyCalls.push({ deploymentId: context?.deploymentId, runId });
        return deriveDeploymentKey(runId, effective);
      },
      runs: {
        ...baseWorld.runs,
        async get(runId, params) {
          const run = await baseWorld.runs.get(runId, params);
          return { ...run, deploymentId: storedDeployments.get(runId) ?? run.deploymentId };
        },
      },
    });

    const oldWorker = createWorldAgentRuntime(
      {
        model: createScriptedModel(["Created on old deployment."]).model,
        modelContextWindowTokens: 128_000,
        name: "cross-deploy-agent",
      },
      { world: makeDeploymentWorld("dpl_old") },
    );
    const turn1 = await oldWorker.deliver("sess-cross-deploy", { message: "hello" });
    expect(turn1.settledTurn?.output).toBe("Created on old deployment.");
    const runId = (await oldWorker.runIdOf("sess-cross-deploy"))!;
    expect(storedDeployments.get(runId)).toBe("dpl_old");
    expect(keyCalls.at(-1)).toEqual({ deploymentId: "dpl_old", runId });

    const newWorker = createWorldAgentRuntime(
      {
        model: createScriptedModel(["Continued on new deployment."]).model,
        modelContextWindowTokens: 128_000,
        name: "cross-deploy-agent",
      },
      { world: makeDeploymentWorld("dpl_new") },
    );
    const turn2 = await newWorker.deliver("sess-cross-deploy", { message: "again" });
    expect(turn2.settledTurn?.output).toBe("Continued on new deployment.");
    expect(keyCalls.at(-1)).toEqual({ deploymentId: "dpl_old", runId });

    const customSeen: string[] = [];
    const legacyKey = async (id: string) => {
      customSeen.push(id);
      return new Uint8Array(32).fill(9);
    };
    const customWorker = createWorldAgentRuntime(
      {
        model: createScriptedModel(["Legacy key works."]).model,
        modelContextWindowTokens: 128_000,
        name: "legacy-key-agent",
      },
      { getEncryptionKeyForRun: legacyKey, world: baseWorld },
    );
    const legacyTurn = await customWorker.deliver("sess-legacy-key", { message: "hi" });
    expect(legacyTurn.settledTurn?.output).toBe("Legacy key works.");
    expect(customSeen).toHaveLength(1);
  });

  it("sets run_created flags and deploymentId, sends follow routing when supported, and emits best-effort run_completed and run_failed", async () => {
    const { world } = createSimulatedWorld({ now: () => Date.now() });
    const baseWorld: WorldPort = world;
    const createdRuns: Array<{
      readonly deploymentId: string;
      readonly executionContext: Record<string, unknown>;
    }> = [];
    const terminalEvents: Array<{
      readonly eventType: string;
      readonly error?: Uint8Array;
    }> = [];
    const queueOpts: Array<{ readonly routing?: "pin" | "follow" }> = [];
    let failNextRunCompleted = false;

    const spiedWorld: WorldPort = {
      ...baseWorld,
      capabilities: {
        ...baseWorld.capabilities,
        queueFollowRouting: true,
      },
      events: {
        ...baseWorld.events,
        async create(runId, data, params) {
          if (data.eventType === "run_created") {
            createdRuns.push({
              deploymentId: data.eventData.deploymentId,
              executionContext: data.eventData.executionContext,
            });
          } else if (data.eventType === "run_completed") {
            if (failNextRunCompleted) {
              failNextRunCompleted = false;
              throw new Error("simulated terminal write error");
            }
            terminalEvents.push({ eventType: data.eventType });
          } else if (data.eventType === "run_failed") {
            terminalEvents.push({ error: data.eventData.error, eventType: data.eventType });
          }
          return baseWorld.events.create(runId, data, params);
        },
      },
      getDeploymentId: async () => "dpl_from_world",
      async queue(topic, message, options) {
        queueOpts.push({ routing: options?.routing });
        return baseWorld.queue(topic, message, options);
      },
    };

    const rt = createWorldAgentRuntime(
      {
        model: createScriptedModel(["Done."]).model,
        modelContextWindowTokens: 128_000,
        name: "phase0-flags",
      },
      { world: spiedWorld },
    );
    await rt.deliver("wrun_sess_complete", { message: "hi" });
    expect(createdRuns[0]).toEqual({
      deploymentId: "dpl_from_world",
      executionContext: {
        eveEncryption: "none",
        eventLimitExempt: true,
        skipStartupRecovery: true,
      },
    });
    expect(queueOpts.length).toBeGreaterThan(0);
    expect(queueOpts.every((opt) => opt.routing === "follow")).toBe(true);

    await rt.end("wrun_sess_complete");
    expect(terminalEvents.map((e) => e.eventType)).toEqual(["run_completed"]);

    failNextRunCompleted = true;
    await rt.deliver("wrun_sess_best_effort", { message: "hi" });
    await expect(rt.end("wrun_sess_best_effort")).resolves.toBeDefined();

    const key = new Uint8Array(32).fill(5);
    const budgetRt = createWorldAgentRuntime(
      {
        limits: {
          sessionUsage: ({ window }) => window.inputTokens >= 10,
        },
        model: createScriptedModel(["Never."]).model,
        modelContextWindowTokens: 128_000,
        name: "phase0-failed",
      },
      {
        encryption: { key },
        externalUsage: async () => ({
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          inputTokens: 50,
          outputTokens: 0,
        }),
        world: spiedWorld,
      },
    );
    await budgetRt.deliver("wrun_sess_failed", { message: "over budget" });
    const failedEvent = terminalEvents.find((e) => e.eventType === "run_failed");
    expect(failedEvent).toBeDefined();
    expect(failedEvent!.error).toBeInstanceOf(Uint8Array);
    expect(new TextDecoder().decode(failedEvent!.error!.subarray(0, 4))).toBe("encr");

    const noFollowOpts: Array<{ readonly routing?: "pin" | "follow" }> = [];
    const legacyWorld: WorldPort = {
      ...baseWorld,
      getDeploymentId: async () => {
        throw new Error("unavailable");
      },
      async queue(topic, message, options) {
        noFollowOpts.push({ routing: options?.routing });
        return baseWorld.queue(topic, message, options);
      },
    };
    const legacyRt = createWorldAgentRuntime(
      {
        model: createScriptedModel(["Ok."]).model,
        modelContextWindowTokens: 128_000,
        name: "no-follow",
      },
      { world: legacyWorld },
    );
    await legacyRt.deliver("sess-no-follow", { message: "hi" });
    expect(noFollowOpts.every((opt) => opt.routing === undefined)).toBe(true);
  });

  it("consults world.getRuntimeDeadline in deliver, detached deliver, and wake, taking the tighter limit", async () => {
    const nowMs = 1_000_000;
    const { world } = createSimulatedWorld({ now: () => nowMs });
    const baseWorld: WorldPort = world;
    let runtimeEndMs = nowMs + 120_000;
    const deadlineWorld: WorldPort = {
      ...baseWorld,
      getRuntimeDeadline: async () => new Date(runtimeEndMs),
    };

    const observedLimits: Array<ReturnType<typeof rt.driveLimits>> = [];
    let toolStarted = Promise.withResolvers<void>();
    let releaseTool = Promise.withResolvers<void>();
    let rt!: ReturnType<typeof createWorldAgentRuntime>;

    const makeRuntime = (maxDurationMs?: number) =>
      createWorldAgentRuntime(
        {
          model: createScriptedModel(async (_opts, call) =>
            call % 2 === 1 ? { toolCall: { id: `c-${call}`, input: {}, name: "wait" } } : "Done.",
          ).model,
          modelContextWindowTokens: 128_000,
          name: "deadline-agent",
          tools: {
            wait: defineTool({
              description: "Capture active driveLimits.",
              execute: async () => {
                toolStarted.resolve();
                await releaseTool.promise;
                return { ok: true };
              },
              inputSchema: z.object({}),
            }),
          },
        },
        {
          handoverReserveMs: 10_000,
          ...(maxDurationMs !== undefined && { maxDurationMs }),
          now: () => nowMs,
          world: deadlineWorld,
        },
      );

    rt = makeRuntime(200_000);
    const attached = rt.deliver("sess-deadline-attached", { message: "go" });
    await toolStarted.promise;
    observedLimits.push(rt.driveLimits("sess-deadline-attached"));
    releaseTool.resolve();
    await attached;
    expect(observedLimits[0]).toEqual({
      cutoffAt: runtimeEndMs - Math.ceil(10_000 / 3),
      deadlineAt: runtimeEndMs - 10_000,
    });

    toolStarted = Promise.withResolvers<void>();
    releaseTool = Promise.withResolvers<void>();
    rt = makeRuntime(60_000);
    const detachedPending: Promise<unknown>[] = [];
    const detachedRt = createWorldAgentRuntime(
      {
        model: createScriptedModel([{ toolCall: { id: "d-1", input: {}, name: "wait" } }, "Done."])
          .model,
        modelContextWindowTokens: 128_000,
        name: "deadline-detached",
        tools: {
          wait: defineTool({
            description: "Capture detached limits.",
            execute: async () => {
              toolStarted.resolve();
              await releaseTool.promise;
              return { ok: true };
            },
            inputSchema: z.object({}),
          }),
        },
      },
      {
        handoverReserveMs: 10_000,
        maxDurationMs: 200_000,
        now: () => nowMs,
        waitUntil: (promise) => detachedPending.push(promise),
        world: deadlineWorld,
      },
    );
    runtimeEndMs = nowMs + 90_000;
    await detachedRt.deliver("sess-deadline-detached", { message: "go" }, { detached: true });
    await toolStarted.promise;
    expect(detachedRt.driveLimits("sess-deadline-detached")).toEqual({
      cutoffAt: runtimeEndMs - Math.ceil(10_000 / 3),
      deadlineAt: runtimeEndMs - 10_000,
    });
    releaseTool.resolve();
    await Promise.all(detachedPending);

    toolStarted = Promise.withResolvers<void>();
    releaseTool = Promise.withResolvers<void>();
    const wakeRt = createWorldAgentRuntime(
      {
        model: createScriptedModel([{ toolCall: { id: "w-1", input: {}, name: "wait" } }, "Woke."])
          .model,
        modelContextWindowTokens: 128_000,
        name: "deadline-wake",
        tools: {
          wait: defineTool({
            description: "Capture wake limits.",
            execute: async () => {
              toolStarted.resolve();
              await releaseTool.promise;
              return { ok: true };
            },
            inputSchema: z.object({}),
          }),
        },
      },
      {
        handoverReserveMs: 10_000,
        maxDurationMs: 50_000,
        now: () => nowMs,
        runInRequest: false,
        world: deadlineWorld,
      },
    );
    await wakeRt.deliver("sess-deadline-wake", { message: "queued" });
    runtimeEndMs = nowMs + 80_000;
    const waking = wakeRt.wake("sess-deadline-wake");
    await toolStarted.promise;
    expect(wakeRt.driveLimits("sess-deadline-wake")).toEqual({
      cutoffAt: nowMs + 50_000 - Math.ceil(10_000 / 3),
      deadlineAt: nowMs + 50_000 - 10_000,
    });
    releaseTool.resolve();
    await waking;
  });

  it("paces default 30s lease heartbeats at 50% of leaseMs instead of 33%", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    try {
      let clock = 1_000_000;
      const { world } = createSimulatedWorld({ now: () => clock });
      const baseWorld: WorldPort = world;
      let stepWrites = 0;
      const spiedWorld: WorldPort = {
        ...baseWorld,
        events: {
          ...baseWorld.events,
          async create(runId, data, params) {
            if (data.eventType === "step_started") stepWrites += 1;
            return baseWorld.events.create(runId, data, params);
          },
        },
      };
      const toolStarted = Promise.withResolvers<void>();
      const releaseTool = Promise.withResolvers<void>();
      const rt = createWorldAgentRuntime(
        {
          model: createScriptedModel(
            [{ toolCall: { id: "hb-1", input: {}, name: "hold" } }, "Done."],
            { chunkDelayInMs: null },
          ).model,
          modelContextWindowTokens: 128_000,
          name: "hb-cadence",
          tools: {
            hold: defineTool({
              description: "Wait.",
              execute: async () => {
                toolStarted.resolve();
                await releaseTool.promise;
                return { ok: true };
              },
              inputSchema: z.object({}),
            }),
          },
        },
        { leaseMs: 30_000, now: () => clock, world: spiedWorld },
      );

      const delivering = rt.deliver("sess-hb-cadence", { message: "hold" });
      await toolStarted.promise;
      const writesAtStart = stepWrites;
      clock += 12_000;
      await vi.advanceTimersByTimeAsync(12_000);
      expect(stepWrites).toBe(writesAtStart);
      clock += 4_000;
      await vi.advanceTimersByTimeAsync(4_000);
      expect(stepWrites).toBe(writesAtStart + 1);
      releaseTool.resolve();
      await delivering;
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps liveProgress deltas out of record.nextLineSeq and serves them via LocalLineFeed without world.streams.get", async () => {
    const { world } = createSimulatedWorld({ now: () => Date.now() });
    const baseWorld: WorldPort = world;
    let streamGets = 0;
    const spiedWorld: WorldPort = {
      ...baseWorld,
      streams: {
        ...baseWorld.streams,
        async get(runId, name, startIndex) {
          streamGets += 1;
          return baseWorld.streams.get(runId, name, startIndex);
        },
      },
    };

    const makeMultiDeltaModel = (deltas: readonly string[]) =>
      new MockLanguageModelV3({
        doStream: async () => ({
          stream: new ReadableStream<LanguageModelV3StreamPart>({
            async start(controller) {
              controller.enqueue({ type: "stream-start", warnings: [] });
              controller.enqueue({ id: "t1", type: "text-start" });
              for (const delta of deltas) {
                controller.enqueue({ delta, id: "t1", type: "text-delta" });
                await new Promise((resolve) => setTimeout(resolve, 10));
              }
              controller.enqueue({ id: "t1", type: "text-end" });
              controller.enqueue({
                finishReason: { raw: "stop", unified: "stop" },
                type: "finish",
                usage: {
                  inputTokens: { cacheRead: 0, cacheWrite: 0, noCache: 1, total: 1 },
                  outputTokens: { reasoning: 0, text: deltas.length, total: deltas.length },
                },
              });
              controller.close();
            },
          }),
        }),
      });

    const singleRt = createWorldAgentRuntime(
      {
        model: makeMultiDeltaModel(["only"]),
        modelContextWindowTokens: 128_000,
        name: "live-perf-single",
      },
      { liveProgress: true, world: spiedWorld },
    );
    await singleRt.deliver("sess-lp-single", { message: "go" });
    const singleNextLineSeq = (await singleRt.getRecord("sess-lp-single"))!.nextLineSeq!;

    const multiRt = createWorldAgentRuntime(
      {
        model: makeMultiDeltaModel(["tok-1 ", "tok-2 ", "tok-3 ", "tok-4 ", "tok-5"]),
        modelContextWindowTokens: 128_000,
        name: "live-perf-multi",
      },
      { liveProgress: true, world: spiedWorld },
    );

    const accepted = Promise.withResolvers<void>();
    const delivering = multiRt.deliver(
      "sess-lp-multi",
      { message: "stream five tokens" },
      { onAccepted: () => accepted.resolve() },
    );
    await accepted.promise;

    const liveAbort = new AbortController();
    const seenDeltas: string[] = [];
    const reading = (async () => {
      for await (const event of multiRt.stream("sess-lp-multi", {
        follow: true,
        signal: liveAbort.signal,
        startIndex: 0,
      })) {
        if (event.type === "content.delta") seenDeltas.push(event.data.delta);
        if (event.type === "delivery.settled") liveAbort.abort();
      }
    })();

    const settled = await delivering;
    await reading;
    expect(settled.settledTurn?.output).toBe("tok-1 tok-2 tok-3 tok-4 tok-5");
    expect(seenDeltas).toEqual(["tok-1 ", "tok-2 ", "tok-3 ", "tok-4 ", "tok-5"]);
    expect(streamGets).toBe(0);

    const multiNextLineSeq = (await multiRt.getRecord("sess-lp-multi"))!.nextLineSeq!;
    expect(multiNextLineSeq).toBe(singleNextLineSeq);

    const crossWorker = createWorldAgentRuntime(
      {
        model: createScriptedModel([]).model,
        modelContextWindowTokens: 128_000,
        name: "live-perf-multi",
      },
      { liveProgress: true, world: baseWorld },
    );
    const crossDeltas: string[] = [];
    for await (const event of crossWorker.stream("sess-lp-multi", { follow: false })) {
      if (event.type === "content.delta") crossDeltas.push(event.data.delta);
    }
    expect(crossDeltas).toEqual(["tok-1 ", "tok-2 ", "tok-3 ", "tok-4 ", "tok-5"]);
  });
});

function withHookAndAttributeWorld(
  base: WorldPort,
  options: { readonly stripMetadata?: boolean } = {},
) {
  const aliasHooks = new Map<
    string,
    { readonly hookId: string; readonly metadata?: unknown; readonly runId: string }
  >();
  const runAttributes = new Map<string, Readonly<Record<string, string>>>();
  const createdEvents: WorldEventCreate[] = [];

  const world: WorldPort = {
    ...base,
    events: {
      ...base.events,
      async create(runId, data, params) {
        createdEvents.push(data);
        if (data.eventType === "run_created" && data.eventData.attributes !== undefined) {
          runAttributes.set(runId, data.eventData.attributes);
        }
        if (data.eventType === "hook_created") {
          const existing = aliasHooks.get(data.eventData.token);
          if (existing !== undefined) {
            if (existing.runId === runId && existing.hookId === data.correlationId) {
              throw Object.assign(new Error(`Hook "${data.correlationId}" already created`), {
                name: "EntityConflictError",
              });
            }
            return {
              event: {
                correlationId: data.correlationId,
                eventData: {
                  conflictingRunId: existing.runId,
                  token: data.eventData.token,
                },
                eventId: "evnt_conflict",
                eventType: "hook_conflict",
              },
            };
          }
          aliasHooks.set(data.eventData.token, {
            hookId: data.correlationId,
            metadata: options.stripMetadata ? undefined : data.eventData.metadata,
            runId,
          });
          return {
            event: {
              correlationId: data.correlationId,
              eventData: data.eventData,
              eventId: "evnt_hook_created",
              eventType: "hook_created",
            },
          };
        }
        return await base.events.create(runId, data, params);
      },
    },
    hooks: {
      async getByToken(token) {
        const found = aliasHooks.get(token);
        if (found !== undefined) {
          return {
            hookId: found.hookId,
            ...(found.metadata !== undefined && { metadata: found.metadata }),
            runId: found.runId,
            token,
          };
        }
        return await base.hooks.getByToken(token);
      },
    },
    runs: {
      ...base.runs,
      async get(runId, params) {
        const run = await base.runs.get(runId, params);
        const attributes = runAttributes.get(runId);
        return attributes === undefined ? run : { ...run, attributes };
      },
    },
  };

  return { createdEvents, runAttributes, world };
}

describe("WorldActor Milestone 2A hosted capabilities", () => {
  it("stamps normalized run attributes on run_created with allowReservedAttributes", async () => {
    const sim = createSimulatedWorld({ now: () => 1_000 });
    const { createdEvents, runAttributes, world } = withHookAndAttributeWorld(
      sim.world as WorldPort,
    );

    const runtime = createWorldAgentRuntime(
      {
        model: createScriptedModel(["Stamped."]).model,
        modelContextWindowTokens: 128_000,
        name: "attr-agent",
      },
      {
        createSessionOptions: {
          attributes: {
            "$eve.agent": "attr-agent",
            "$eve.session_readers": "user:alice",
          },
        },
        world,
      },
    );

    await runtime.deliver(
      "s-attrs",
      { message: "Hello" },
      {
        createSessionOptions: {
          attributes: {
            "$eve.session_address": "slack:C123:T456",
            "$eve.invocation_id": "inv_1",
          },
        },
      },
    );

    const runId = await runtime.runIdOf("s-attrs");
    expect(runId).toBeDefined();
    expect(runAttributes.get(runId!)).toEqual({
      "$eve.agent": "attr-agent",
      "$eve.invocation_id": "inv_1",
      "$eve.session_address": "slack:C123:T456",
      "$eve.session_readers": "user:alice",
    });
    const runCreated = createdEvents.find((event) => event.eventType === "run_created");
    expect(
      runCreated?.eventType === "run_created" && runCreated.eventData.allowReservedAttributes,
    ).toBe(true);
  });

  it("binds and resolves O(1) continuation aliases with metadata and startHook fallback", async () => {
    const sim = createSimulatedWorld({ now: () => 2_000 });
    const withMeta = withHookAndAttributeWorld(sim.world as WorldPort);
    const runtime = createWorldAgentRuntime(
      {
        model: createScriptedModel(["Hi."]).model,
        modelContextWindowTokens: 128_000,
        name: "alias-agent",
      },
      { world: withMeta.world },
    );

    await runtime.deliver("s-alias-1", { message: "Hello" });
    await runtime.bindContinuationAlias("s-alias-1", "slack:C1:T1");
    await runtime.bindContinuationAlias("s-alias-1", "slack:C1:T1");

    expect(await runtime.resolveContinuationAlias("slack:C1:T1")).toBe("s-alias-1");
    expect(await runtime.resolveContinuationAlias("slack:missing")).toBeUndefined();

    await runtime.deliver("s-alias-2", { message: "Other" });
    await expect(runtime.bindContinuationAlias("s-alias-2", "slack:C1:T1")).rejects.toThrow(
      /already bound/,
    );

    const simFallback = createSimulatedWorld({ now: () => 3_000 });
    const withoutMeta = withHookAndAttributeWorld(simFallback.world as WorldPort, {
      stripMetadata: true,
    });
    const fallbackRuntime = createWorldAgentRuntime(
      {
        model: createScriptedModel(["Hi."]).model,
        modelContextWindowTokens: 128_000,
        name: "alias-fallback",
      },
      { world: withoutMeta.world },
    );
    await fallbackRuntime.deliver("s-alias-fallback", { message: "Hello" });
    await fallbackRuntime.bindContinuationAlias("s-alias-fallback", "thread:99");
    expect(await fallbackRuntime.resolveContinuationAlias("thread:99")).toBe("s-alias-fallback");
  });

  it("enforces sessionTimeoutMs, runs SandboxTerminalCleanupKey, and emits run_completed", async () => {
    let clock = 100_000;
    const sim = createSimulatedWorld({ now: () => clock });
    const { createdEvents, world } = withHookAndAttributeWorld(sim.world as WorldPort);
    const cleanupReasons: string[] = [];

    const lifecycle = createRuntimeStepLifecycle();
    const basePort = lifecycle.port;
    const instrumentedLifecycle = {
      ...basePort,
      async openStep(args: Parameters<NonNullable<typeof basePort.openStep>>[0]) {
        args.ctx.setVirtualContext(SandboxTerminalCleanupKey, async (reason) => {
          cleanupReasons.push(reason);
        });
        return await basePort.openStep!(args);
      },
    };

    const runtime = createWorldAgentRuntime(
      {
        model: createScriptedModel(["First reply.", "Second reply."]).model,
        modelContextWindowTokens: 128_000,
        name: "timeout-agent",
      },
      {
        hostPorts: { host: { stepLifecycle: instrumentedLifecycle } },
        now: () => clock,
        sessionTimeoutMs: 60_000,
        world,
      },
    );

    try {
      await runtime.deliver("wrun_s_timeout", { message: "Turn 1" });
      const afterFirst = await runtime.getRecord("wrun_s_timeout");
      expect(afterFirst?.idleTimeoutAt).toBe(160_000);
      expect(afterFirst?.wakeAt).toBe(160_000);

      clock = 130_000;
      await runtime.deliver("wrun_s_timeout", { message: "Turn 2" });
      const afterSecond = await runtime.getRecord("wrun_s_timeout");
      expect(afterSecond?.idleTimeoutAt).toBe(190_000);
      expect(afterSecond?.wakeAt).toBe(190_000);

      clock = 189_999;
      await runtime.handleQueueMessage(sim.queued.at(-1)!.message);
      expect(cleanupReasons).toEqual([]);

      clock = 190_000;
      await runtime.wake("wrun_s_timeout");
      expect(cleanupReasons).toEqual(["completed"]);
      expect(createdEvents.some((event) => event.eventType === "run_completed")).toBe(true);

      const events: string[] = [];
      for await (const event of runtime.stream("wrun_s_timeout", { follow: false })) {
        if (event.type === "session.ended") events.push(`${event.type}:${event.data.outcome}`);
      }
      expect(events).toContain("session.ended:completed");
    } finally {
      await lifecycle.close();
    }
  });

  it("captures traceCarrier into WakeInput and restores it in wakeFromQueue", async () => {
    let clock = 500_000;
    const sim = createSimulatedWorld({ now: () => clock });
    const traceKey = Symbol("world-actor-test-trace");
    const observedTraces: unknown[] = [];
    let currentOtelCtx: Context = ROOT_CONTEXT;

    otelContext.setGlobalContextManager({
      active: () => currentOtelCtx,
      bind: (_ctx, target) => target,
      disable() {
        currentOtelCtx = ROOT_CONTEXT;
        return this;
      },
      enable() {
        return this;
      },
      with(ctx, fn, thisArg, ...args) {
        const previous = currentOtelCtx;
        currentOtelCtx = ctx;
        try {
          const result = fn.apply(thisArg, args);
          if (result instanceof Promise) {
            return result.finally(() => {
              currentOtelCtx = previous;
            }) as ReturnType<typeof fn>;
          }
          currentOtelCtx = previous;
          return result;
        } catch (error) {
          currentOtelCtx = previous;
          throw error;
        }
      },
    });
    otelPropagation.setGlobalPropagator({
      extract(ctx, carrier, getter) {
        const value = getter.get(carrier, "traceparent");
        return value !== undefined ? ctx.setValue(traceKey, value) : ctx;
      },
      fields: () => ["traceparent"],
      inject(ctx, carrier, setter) {
        const value = ctx.getValue(traceKey);
        if (typeof value === "string") setter.set(carrier, "traceparent", value);
      },
    });

    try {
      const runtime = createWorldAgentRuntime(
        {
          model: createScriptedModel(() => {
            observedTraces.push(otelContext.active().getValue(traceKey));
            return "Traced reply.";
          }).model,
          modelContextWindowTokens: 128_000,
          name: "trace-agent",
        },
        {
          now: () => clock,
          runInRequest: false,
          world: sim.world as WorldPort,
        },
      );

      await otelContext.with(
        otelContext
          .active()
          .setValue(traceKey, "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01"),
        async () => {
          await runtime.deliver("s-trace", { message: "Trace me" });
        },
      );

      const wakeEnvelope = sim.queued.at(-1)?.message as {
        readonly input?: { readonly traceCarrier?: Readonly<Record<string, string>> };
      };
      expect(wakeEnvelope?.input?.traceCarrier).toEqual({
        traceparent: "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01",
      });

      clock += 100;
      await runtime.handleQueueMessage(wakeEnvelope);
      expect(observedTraces).toEqual(["00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01"]);
    } finally {
      otelPropagation.disable();
      otelContext.disable();
    }
  });

  it("reports getStreamTailInfo and emits out-of-band data on idle and active sessions", async () => {
    const sim = createSimulatedWorld({ now: () => 600_000 });
    let releaseTool!: () => void;
    const toolGate = new Promise<void>((resolve) => {
      releaseTool = resolve;
    });
    let toolEntered!: () => void;
    const toolEnteredPromise = new Promise<void>((resolve) => {
      toolEntered = resolve;
    });

    const runtime = createWorldAgentRuntime(
      {
        model: createScriptedModel([
          "First.",
          { toolCall: { id: "hold-1", input: {}, name: "hold" } },
          "Second.",
        ]).model,
        modelContextWindowTokens: 128_000,
        name: "emit-data-agent",
        tools: {
          hold: defineTool({
            description: "Hold turn open.",
            execute: async () => {
              toolEntered();
              await toolGate;
              return { ok: true };
            },
            inputSchema: z.object({}),
          }),
        },
      },
      { world: sim.world as WorldPort },
    );

    expect(await runtime.getStreamTailInfo("s-missing")).toEqual({ tailIndex: -1 });

    await runtime.deliver("s-emit", { message: "One" });
    const tailBefore = await runtime.getStreamTailInfo("s-emit");
    expect(tailBefore.tailIndex).toBeGreaterThanOrEqual(0);
    expect(tailBefore.version).toBe("27");

    await runtime.emitData("s-emit", {
      data: { kind: "title", value: "Idle Title" },
      meta: { at: "2026-12-28T00:00:00.000Z", endOfLine: true, position: { index: 0, line: 0 } },
      type: "data.emitted",
    });

    const tailAfter = await runtime.getStreamTailInfo("s-emit");
    expect(tailAfter.tailIndex).toBe(tailBefore.tailIndex + 1);

    const activeTurn = runtime.deliver("s-emit", { message: "Two" });
    await toolEnteredPromise;

    await runtime.emitData("s-emit", {
      data: { kind: "status", value: "Working..." },
      meta: { at: "2026-12-28T00:00:01.000Z", endOfLine: true, position: { index: 0, line: 0 } },
      type: "data.emitted",
    });

    releaseTool();
    const second = await activeTurn;
    expect(second.settledTurn?.output).toBe("Second.");

    const dataValues: unknown[] = [];
    for await (const event of runtime.stream("s-emit", { follow: false })) {
      if (event.type === "data.emitted") dataValues.push(event.data);
    }
    expect(dataValues).toEqual([
      { kind: "title", value: "Idle Title" },
      { kind: "status", value: "Working..." },
    ]);
  });

  it("persists callbackBaseUrl across cold lifecycle instances and binds ToolChannelKey, ToolStubsKey, and schedule keys", async () => {
    const channels = resolveChannelsFromConfig({
      notify: defineChannel({
        routes: [{ handler: async () => new Response("ok"), method: "POST", path: "/notify" }],
      }),
    });

    const firstLifecycle = createRuntimeStepLifecycle({
      schedule: { definition: "daily-digest", instance: "inst-1", occurrenceId: "occ-1" },
      toolStubs: { rules: [], token: "stub-tok-1" },
    });
    firstLifecycle.setCallbackBaseUrl("https://app.example.com/", "s-life");

    const emptyHarness = { activeStages: 0, layers: [], naked: false };
    const ctx1 = new ContextContainer();
    ctx1.set(SessionIdKey, "s-life");
    ctx1.set(AuthKey, null);
    const scope1 = await firstLifecycle.bindNode({ channels }).openStep!({
      abortSignal: new AbortController().signal,
      ctx: ctx1,
      harness: emptyHarness,
      session: {
        compaction: {},
        continuationToken: "actor:s-life",
        history: [],
        sessionId: "s-life",
      },
    });
    expect(ctx1.get(CallbackBaseUrlKey)).toBe("https://app.example.com");
    expect(ctx1.get(ScheduleIdKey)).toBe("daily-digest");
    expect(ctx1.get(ScheduleInstanceKey)).toBe("inst-1");
    expect(ctx1.get(OccurrenceIdKey)).toBe("occ-1");
    expect(ctx1.get(ToolStubsKey)).toEqual({ rules: [], token: "stub-tok-1" });
    expect(ctx1.get(ToolChannelKey)?.to).toBeTypeOf("function");

    const committed = await scope1.commit!(scope1.session);
    expect(readPersistedCallbackBaseUrl(committed.state)).toBe("https://app.example.com");
    await firstLifecycle.close();

    const coldLifecycle = createRuntimeStepLifecycle();
    const ctx2 = new ContextContainer();
    ctx2.set(SessionIdKey, "s-life");
    ctx2.set(AuthKey, null);
    await coldLifecycle.port.openStep!({
      abortSignal: new AbortController().signal,
      ctx: ctx2,
      harness: emptyHarness,
      session: committed,
    });
    expect(ctx2.get(CallbackBaseUrlKey)).toBe("https://app.example.com");
    await coldLifecycle.close();
  });

  it("hashes inline sandbox sourceRevision deterministically across cold starts", () => {
    const prevDeployId = process.env.VERCEL_DEPLOYMENT_ID;
    const prevCodeRev = process.env.EVE_CODE_REVISION;
    const env = defineSandboxProvider({
      environment: () => ({
        onSessionEnd: async () => undefined,
        prepare: async () => ({}),
        resume: async () => {
          throw new Error("not used");
        },
        start: async () => {
          throw new Error("not used");
        },
      }),
      name: "test-sandbox",
    }).environment({
      prepare: async () => undefined,
    });

    try {
      process.env.VERCEL_DEPLOYMENT_ID = "dpl_stable_1";
      delete process.env.EVE_CODE_REVISION;

      const first = normalizeInlineSandbox(env, "coder", "root", "/tmp/a", undefined, undefined, [
        "/tmp/ws",
      ]);
      const second = normalizeInlineSandbox(env, "coder", "root", "/tmp/b", undefined, undefined, [
        "/tmp/ws",
      ]);
      expect(first.registry.sandbox.definition.revisionHash).toBe(
        second.registry.sandbox.definition.revisionHash,
      );

      process.env.VERCEL_DEPLOYMENT_ID = "dpl_stable_2";
      const third = normalizeInlineSandbox(env, "coder", "root", "/tmp/c", undefined, undefined, [
        "/tmp/ws",
      ]);
      expect(third.registry.sandbox.definition.revisionHash).not.toBe(
        first.registry.sandbox.definition.revisionHash,
      );
    } finally {
      if (prevDeployId === undefined) delete process.env.VERCEL_DEPLOYMENT_ID;
      else process.env.VERCEL_DEPLOYMENT_ID = prevDeployId;
      if (prevCodeRev === undefined) delete process.env.EVE_CODE_REVISION;
      else process.env.EVE_CODE_REVISION = prevCodeRev;
    }
  });

  it("durably posts and executes cross-instance end and clear controls while another replica holds the lease", async () => {
    const { world } = createSimulatedWorld({ now: () => Date.now() });

    const runBlockedScenario = async (sessionId: string) => {
      let notifyStarted!: () => void;
      const toolStarted = new Promise<void>((resolve) => {
        notifyStarted = resolve;
      });
      let releaseTool!: () => void;
      const toolGate = new Promise<void>((resolve) => {
        releaseTool = resolve;
      });

      const makeRuntime = () =>
        createWorldAgentRuntime(
          {
            instructions: "Call hold once.",
            model: createScriptedModel([
              { toolCall: { id: "hold-1", input: {}, name: "hold" } },
              "Finished turn.",
            ]).model,
            modelContextWindowTokens: 128_000,
            name: "cross-control-agent",
            tools: {
              hold: defineTool({
                description: "Wait until released.",
                execute: async () => {
                  notifyStarted();
                  await toolGate;
                  return { ok: true };
                },
                inputSchema: z.object({}),
              }),
            },
          },
          { maxStepsPerSlice: 1, world },
        );

      const replicaA = makeRuntime();
      const replicaB = makeRuntime();
      const turnPromise = replicaA.deliver(sessionId, { message: "Run hold" });
      await toolStarted;
      return { releaseTool, replicaA, replicaB, turnPromise };
    };

    const endCase = await runBlockedScenario("s-cross-end");
    const endResult = await endCase.replicaB.end("s-cross-end", "remote_stop");
    expect(endResult.queuedOnly).toBe(true);
    endCase.releaseTool();
    await endCase.turnPromise;

    const endedRecord = await endCase.replicaA.getRecord("s-cross-end");
    expect(endedRecord?.ownerId).toBeUndefined();
    expect(endedRecord?.pendingControls).toBeUndefined();
    const endedEvents: Array<{ readonly outcome?: string; readonly type: string }> = [];
    for await (const event of endCase.replicaA.stream("s-cross-end", { follow: false })) {
      endedEvents.push({
        ...(event.type === "session.ended" && { outcome: event.data.outcome }),
        type: event.type,
      });
    }
    expect(endedEvents).toContainEqual({ outcome: "completed", type: "session.ended" });

    const clearCase = await runBlockedScenario("s-cross-clear");
    const clearResult = await clearCase.replicaB.clear("s-cross-clear");
    expect(clearResult.queuedOnly).toBe(true);
    clearCase.releaseTool();
    await clearCase.turnPromise;

    const clearedRecord = await clearCase.replicaA.getRecord("s-cross-clear");
    expect(clearedRecord?.ownerId).toBeUndefined();
    expect(clearedRecord?.pendingControls).toBeUndefined();
    expect(await clearCase.replicaA.history("s-cross-clear")).toEqual([]);
  });

  it("delivers liveProgress deltas to readers connecting at startIndex = nextLineSeq on both local feed and raw stream", async () => {
    const { world } = createSimulatedWorld({ now: () => Date.now() });
    let turnNumber = 0;
    let releaseModel!: () => void;
    const finishModelGate = new Promise<void>((resolve) => {
      releaseModel = resolve;
    });

    const streamingModel = new MockLanguageModelV3({
      doStream: async () => {
        turnNumber += 1;
        if (turnNumber === 1) {
          const parts: LanguageModelV3StreamPart[] = [
            { id: "t1", type: "text-start" },
            { delta: "First turn.", id: "t1", type: "text-delta" },
            { id: "t1", type: "text-end" },
            {
              finishReason: { raw: "stop", unified: "stop" },
              type: "finish",
              usage: {
                inputTokens: { cacheRead: 0, cacheWrite: 0, noCache: 10, total: 10 },
                outputTokens: { reasoning: 0, text: 5, total: 5 },
              },
            },
          ];
          return {
            stream: new ReadableStream<LanguageModelV3StreamPart>({
              start(controller) {
                for (const part of parts) controller.enqueue(part);
                controller.close();
              },
            }),
          };
        }
        return {
          stream: new ReadableStream<LanguageModelV3StreamPart>({
            async start(controller) {
              controller.enqueue({ id: "t2", type: "text-start" });
              controller.enqueue({ delta: "hello ", id: "t2", type: "text-delta" });
              await finishModelGate;
              controller.enqueue({ delta: "world", id: "t2", type: "text-delta" });
              controller.enqueue({ id: "t2", type: "text-end" });
              controller.enqueue({
                finishReason: { raw: "stop", unified: "stop" },
                type: "finish",
                usage: {
                  inputTokens: { cacheRead: 0, cacheWrite: 0, noCache: 10, total: 10 },
                  outputTokens: { reasoning: 0, text: 5, total: 5 },
                },
              });
              controller.close();
            },
          }),
        };
      },
    });

    const makeRuntime = () =>
      createWorldAgentRuntime(
        {
          model: streamingModel,
          modelContextWindowTokens: 128_000,
          name: "live-progress-agent",
        },
        { liveProgress: true, world },
      );

    const writer = makeRuntime();
    const remoteReader = makeRuntime();

    const first = await writer.deliver("s-live-startindex", { message: "One" });
    expect(first.settledTurn?.output).toBe("First turn.");
    const tail = await writer.getStreamTailInfo("s-live-startindex");
    const nextLineSeq = tail.tailIndex + 1;
    expect(nextLineSeq).toBeGreaterThan(0);

    const waitForDelta = async (runtime: ReturnType<typeof makeRuntime>) => {
      const abort = new AbortController();
      const deltas: string[] = [];
      for await (const event of runtime.stream("s-live-startindex", {
        follow: true,
        signal: abort.signal,
        startIndex: nextLineSeq,
      })) {
        if (event.type === "content.delta") {
          deltas.push(event.data.delta);
          if (event.data.delta === "hello ") {
            abort.abort();
            break;
          }
        }
      }
      return deltas;
    };

    const localDeltaPromise = waitForDelta(writer);
    const rawDeltaPromise = waitForDelta(remoteReader);
    const secondTurnPromise = writer.deliver("s-live-startindex", { message: "Two" });

    const [localDeltas, rawDeltas] = await Promise.all([localDeltaPromise, rawDeltaPromise]);
    releaseModel();
    const second = await secondTurnPromise;

    expect(localDeltas).toContain("hello ");
    expect(rawDeltas).toContain("hello ");
    expect(second.settledTurn?.output).toBe("hello world");
  });

  it("invalidates LocalLineFeed when writeDirectLine observes a sequence gap instead of leaving a hole", async () => {
    const { world } = createSimulatedWorld({ now: () => Date.now() });
    const makeRuntime = () =>
      createWorldAgentRuntime(
        {
          model: createScriptedModel(["Reply from A.", "Reply from B."]).model,
          modelContextWindowTokens: 128_000,
          name: "direct-gap-agent",
        },
        { world },
      );

    const replicaA = makeRuntime();
    const replicaB = makeRuntime();

    await replicaA.deliver("s-direct-gap", { message: "Turn 1" });
    const afterA = await replicaA.getRecord("s-direct-gap");
    const startSeq = afterA?.nextLineSeq ?? 0;
    expect(startSeq).toBeGreaterThan(0);

    await replicaB.deliver("s-direct-gap", { message: "Turn 2" });
    const afterB = await replicaB.getRecord("s-direct-gap");
    const afterBSeq = afterB?.nextLineSeq ?? 0;
    expect(afterBSeq).toBeGreaterThan(startSeq);

    await replicaA.emitData("s-direct-gap", {
      data: { kind: "status", value: "after-b" },
      meta: { at: "2026-12-28T00:00:00.000Z", endOfLine: true, position: { index: 0, line: 0 } },
      type: "data.emitted",
    });

    const abort = new AbortController();
    const seenSeqs: number[] = [];
    const seenTypes: string[] = [];
    for await (const entry of replicaA.lines("s-direct-gap", {
      follow: true,
      signal: abort.signal,
      startIndex: startSeq,
    })) {
      seenSeqs.push(entry.seq);
      if ("facts" in entry.line) {
        for (const fact of entry.line.facts) {
          if (typeof fact === "object" && fact !== null && "type" in fact) {
            seenTypes.push(String((fact as { readonly type: unknown }).type));
          }
        }
      }
      if (entry.seq >= afterBSeq) {
        abort.abort();
        break;
      }
    }

    const expectedSeqs = Array.from(
      { length: afterBSeq - startSeq + 1 },
      (_, idx) => startSeq + idx,
    );
    expect(seenSeqs).toEqual(expectedSeqs);
    expect(seenTypes).toContain("turn.settled");
    expect(seenTypes).toContain("data.emitted");
  });

  it("serializes bindContinuationAlias through an active drive lease without losing the lease and absorbs concurrent mailbox posts", async () => {
    const world = createMemoryWorld({ now: () => 700_000 });
    const dispatchedSeqs: number[] = [];
    let runtime!: ReturnType<typeof createWorldAgentRuntime>;

    runtime = createWorldAgentRuntime(
      {
        model: createScriptedModel(["Channel reply."]).model,
        modelContextWindowTokens: 128_000,
        name: "mid-turn-alias-agent",
      },
      {
        channelHost: {
          async dispatchCommitted(args) {
            await runtime.bindContinuationAlias(args.sessionId, "slack:C9:T9");
            dispatchedSeqs.push(args.throughSeq);
            return {
              ...args.binding,
              dispatchedSeq: args.throughSeq,
            };
          },
          async dispatchProgress() {},
          async recover(args) {
            return args.binding;
          },
        },
        world,
      },
    );

    try {
      const result = await runtime.deliver(
        "s-mid-alias",
        { message: "Hello channel" },
        {
          channelMeta: {
            channelKey: "slack:C9:T9",
          },
        },
      );

      expect(result.settledTurn?.output).toBe("Channel reply.");
      expect(dispatchedSeqs.length).toBeGreaterThan(0);
      expect(await runtime.resolveContinuationAlias("slack:C9:T9")).toBe("s-mid-alias");
      const record = await runtime.getRecord("s-mid-alias");
      expect(record?.channel?.dispatchedSeq).toBe(dispatchedSeqs.at(-1));
      expect(record?.ownerId).toBeUndefined();

      const io = createRunIo({ world }, 9);
      const handle = (await io.open("s-mid-alias", false))!;
      await io.load(handle);
      let injectedPost = false;
      const interceptWorld: WorldPort = {
        ...world,
        events: {
          ...world.events,
          async create(runId, data, params) {
            if (data.eventType === "hook_created" && !injectedPost) {
              injectedPost = true;
              await io.post(
                handle,
                {
                  input: {
                    deliveries: [{ deliveryId: "del-concurrent-mail", parts: [] }],
                    deliveryId: "del-concurrent-mail",
                    message: "Concurrent mail",
                  },
                  kind: "input",
                },
                "del-concurrent-mail",
              );
            }
            return await world.events.create(runId, data, params);
          },
        },
      };
      const io2 = createRunIo({ world: interceptWorld }, 9);
      const handle2 = (await io2.open("s-mid-alias", false))!;
      await io2.bindContinuationAlias("s-mid-alias", "slack:C9:T10");
      const casSeen = await io2.cas(handle2, (current) => ({
        kind: "done",
        result: current?.pendingInputs.map((entry) => entry.deliveryId) ?? [],
      }));
      expect(casSeen.result).toContain("del-concurrent-mail");
    } finally {
      await world.close();
    }
  });

  it("reconciles tail on WS-closed TRANSPORT error when first write committed instead of losing the lease", async () => {
    const baseWorld = createMemoryWorld({ now: () => 800_000 });
    let failNextStepWriteAfterCommit = false;
    const stepCreateCounts = new Map<string, number>();
    let failedCorrelationId: string | undefined;
    const world: WorldPort = {
      ...baseWorld,
      events: {
        ...baseWorld.events,
        async create(runId, data, params) {
          if (data.eventType === "step_started") {
            stepCreateCounts.set(
              data.correlationId,
              (stepCreateCounts.get(data.correlationId) ?? 0) + 1,
            );
            const committed = await baseWorld.events.create(runId, data, params);
            if (failNextStepWriteAfterCommit) {
              failNextStepWriteAfterCommit = false;
              failedCorrelationId = data.correlationId;
              throw Object.assign(new Error("WS connection closed before ack"), {
                code: "TRANSPORT",
              });
            }
            return committed;
          }
          return await baseWorld.events.create(runId, data, params);
        },
      },
    };

    try {
      const runtime = createWorldAgentRuntime(
        {
          model: createScriptedModel(["Turn 1.", "Turn 2."]).model,
          modelContextWindowTokens: 128_000,
          name: "ws-closed-agent",
        },
        { world },
      );

      await runtime.deliver("s-ws-closed", { message: "One" });
      failNextStepWriteAfterCommit = true;
      const second = await runtime.deliver("s-ws-closed", { message: "Two" });

      expect(second.settledTurn?.output).toBe("Turn 2.");
      expect(failedCorrelationId).toBeDefined();
      expect(stepCreateCounts.get(failedCorrelationId!)).toBe(1);
      const history = await runtime.history("s-ws-closed");
      expect(history.filter((m) => m.role === "assistant")).toHaveLength(2);
    } finally {
      await baseWorld.close();
    }
  });

  it("serializes concurrent idle emitData calls even when stream writes complete in reversed order", async () => {
    const baseWorld = createMemoryWorld({ now: () => 900_000 });
    let holdFirstEmit = false;
    let heldCount = 0;
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let firstEntered!: () => void;
    const firstEnteredPromise = new Promise<void>((resolve) => {
      firstEntered = resolve;
    });

    const wrapWrite = async (fn: () => Promise<void>) => {
      if (holdFirstEmit) {
        heldCount += 1;
        if (heldCount === 1) {
          firstEntered();
          await firstGate;
          await fn();
          return;
        }
        await fn();
        releaseFirst();
        return;
      }
      await fn();
    };

    const world: WorldPort = {
      ...baseWorld,
      streams: {
        ...baseWorld.streams,
        write: (runId, name, chunk) => wrapWrite(() => baseWorld.streams.write(runId, name, chunk)),
        writeMulti: (runId, name, chunks) =>
          wrapWrite(() => baseWorld.streams.writeMulti!(runId, name, chunks)),
      },
    };

    try {
      const runtime = createWorldAgentRuntime(
        {
          model: createScriptedModel(["Seeded."]).model,
          modelContextWindowTokens: 128_000,
          name: "idle-emit-order-agent",
        },
        { world },
      );

      await runtime.deliver("s-idle-race", { message: "Init" });
      const runId = (await runtime.runIdOf("s-idle-race"))!;
      expect(eveStreamName(runId)).toBe(`strm_${runId.slice("wrun_".length)}_eve`);

      holdFirstEmit = true;
      const firstEmit = runtime.emitData("s-idle-race", {
        data: { kind: "status", value: "first" },
        meta: { at: "2026-12-28T00:00:00.000Z", endOfLine: true, position: { index: 0, line: 0 } },
        type: "data.emitted",
      });
      await firstEnteredPromise;
      const secondEmit = runtime.emitData("s-idle-race", {
        data: { kind: "status", value: "second" },
        meta: { at: "2026-12-28T00:00:01.000Z", endOfLine: true, position: { index: 0, line: 0 } },
        type: "data.emitted",
      });

      await Promise.all([firstEmit, secondEmit]);
      holdFirstEmit = false;

      const emitted: unknown[] = [];
      for await (const event of runtime.stream("s-idle-race", { follow: false })) {
        if (event.type === "data.emitted") emitted.push(event.data);
      }
      expect(emitted).toHaveLength(2);
      expect(emitted).toContainEqual({ kind: "status", value: "first" });
      expect(emitted).toContainEqual({ kind: "status", value: "second" });
    } finally {
      await baseWorld.close();
    }
  });

  it("retries transient completeRun failures and releases continuation aliases", async () => {
    const baseWorld = createMemoryWorld({ now: () => 950_000 });
    let completeAttempts = 0;
    const world: WorldPort = {
      ...baseWorld,
      events: {
        ...baseWorld.events,
        async create(runId, data, params) {
          if (data.eventType === "run_completed") {
            completeAttempts += 1;
            if (completeAttempts < 3) {
              throw Object.assign(new Error("Transient 503"), { status: 503 });
            }
          }
          return await baseWorld.events.create(runId, data, params);
        },
      },
    };

    try {
      const runtime = createWorldAgentRuntime(
        {
          model: createScriptedModel(["Done."]).model,
          modelContextWindowTokens: 128_000,
          name: "complete-retry-agent",
        },
        { world },
      );

      await runtime.deliver("wrun_complete_retry", { message: "Hello" });
      await runtime.bindContinuationAlias("wrun_complete_retry", "alias:release-me");
      expect(await runtime.resolveContinuationAlias("alias:release-me")).toBe(
        "wrun_complete_retry",
      );

      await runtime.end("wrun_complete_retry", "done");

      expect(completeAttempts).toBe(3);
      expect(baseWorld.runStatus("wrun_complete_retry")).toBe("completed");
      expect(await runtime.resolveContinuationAlias("alias:release-me")).toBeUndefined();
    } finally {
      await baseWorld.close();
    }
  });

  it("resolves latest deployment on follow-routing fallback even when VERCEL_DEPLOYMENT_ID is set", async () => {
    const prevDeploymentId = process.env.VERCEL_DEPLOYMENT_ID;
    const baseWorld = createMemoryWorld({ now: () => 980_000 });
    const calls: WorldQueueOptions[] = [];
    let latestLookups = 0;
    let shouldFailLatest = false;

    const world: WorldPort = {
      ...baseWorld,
      capabilities: { ...baseWorld.capabilities, queueFollowRouting: false },
      async resolveLatestDeploymentId() {
        latestLookups += 1;
        if (shouldFailLatest) throw new Error("lookup failed");
        return "dpl_latest_prod";
      },
      async queue(topic, message, options) {
        if (options !== undefined) calls.push(options);
        return await baseWorld.queue(topic, message, options);
      },
    };

    try {
      process.env.VERCEL_DEPLOYMENT_ID = "dpl_stale_sender";
      const io = createRunIo({ world }, 9);
      const handle = (await io.open("s-follow-fallback", true))!;

      await io.enqueue(
        handle,
        { eve: 1, reason: "drive", sessionId: "s-follow-fallback" },
        { routing: "follow" },
      );
      await io.enqueue(
        handle,
        { eve: 1, reason: "handover", sessionId: "s-follow-fallback" },
        { delaySeconds: 0 },
      );
      await io.enqueue(
        handle,
        { eve: 1, reason: "drive", sessionId: "s-follow-fallback" },
        { deploymentId: "dpl_explicit_pin" },
      );

      expect(calls.map((c) => ({ deploymentId: c.deploymentId, routing: c.routing }))).toEqual([
        { deploymentId: "dpl_latest_prod", routing: undefined },
        { deploymentId: "dpl_latest_prod", routing: undefined },
        { deploymentId: "dpl_explicit_pin", routing: undefined },
      ]);
      expect(latestLookups).toBe(1);

      shouldFailLatest = true;
      const ioFallback = createRunIo({ world }, 9);
      const handleFallback = (await ioFallback.open("s-follow-fallback", false))!;
      await ioFallback.enqueue(
        handleFallback,
        { eve: 1, reason: "drive", sessionId: "s-follow-fallback" },
        { routing: "follow" },
      );
      expect(calls.at(-1)?.deploymentId).toBe("dpl_stale_sender");
    } finally {
      if (prevDeploymentId === undefined) delete process.env.VERCEL_DEPLOYMENT_ID;
      else process.env.VERCEL_DEPLOYMENT_ID = prevDeploymentId;
      await baseWorld.close();
    }
  });

  it("pins preview Vercel deployments to VERCEL_DEPLOYMENT_ID without calling resolveLatestDeploymentId", async () => {
    const prevDeploymentId = process.env.VERCEL_DEPLOYMENT_ID;
    const prevVercelEnv = process.env.VERCEL_ENV;
    const baseWorld = createMemoryWorld({ now: () => 985_000 });
    const calls: WorldQueueOptions[] = [];
    let latestLookups = 0;

    const world: WorldPort = {
      ...baseWorld,
      capabilities: { ...baseWorld.capabilities, queueFollowRouting: false },
      async resolveLatestDeploymentId() {
        latestLookups += 1;
        return "dpl_latest_prod";
      },
      async queue(topic, message, options) {
        if (options !== undefined) calls.push(options);
        return await baseWorld.queue(topic, message, options);
      },
    };

    try {
      process.env.VERCEL_ENV = "preview";
      process.env.VERCEL_DEPLOYMENT_ID = "dpl_preview_123";
      const io = createRunIo({ world }, 9);
      const handle = (await io.open("s-preview-pin", true))!;

      await io.enqueue(
        handle,
        { eve: 1, reason: "drive", sessionId: "s-preview-pin" },
        { routing: "follow" },
      );
      await io.enqueue(
        handle,
        { eve: 1, reason: "alarm", sessionId: "s-preview-pin" },
        { delaySeconds: 30 },
      );
      await io.enqueue(
        handle,
        { eve: 1, reason: "drive", sessionId: "s-preview-pin" },
        { deploymentId: "dpl_explicit_pin" },
      );

      expect(calls.map((c) => c.deploymentId)).toEqual([
        "dpl_preview_123",
        "dpl_preview_123",
        "dpl_explicit_pin",
      ]);
      expect(latestLookups).toBe(0);

      process.env.VERCEL_ENV = "production";
      const prodIo = createRunIo({ world }, 9);
      const prodHandle = (await prodIo.open("s-preview-pin", false))!;
      await prodIo.enqueue(
        prodHandle,
        { eve: 1, reason: "drive", sessionId: "s-preview-pin" },
        { routing: "follow" },
      );
      expect(calls.at(-1)?.deploymentId).toBe("dpl_latest_prod");
      expect(latestLookups).toBe(1);
    } finally {
      if (prevDeploymentId === undefined) delete process.env.VERCEL_DEPLOYMENT_ID;
      else process.env.VERCEL_DEPLOYMENT_ID = prevDeploymentId;
      if (prevVercelEnv === undefined) delete process.env.VERCEL_ENV;
      else process.env.VERCEL_ENV = prevVercelEnv;
      await baseWorld.close();
    }
  });

  it("hydrates JSON-round-tripped eve-sandbox: file and image parts inside tool result outputs", async () => {
    const files = new Map<string, Uint8Array>();
    const png = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
      "base64",
    );
    const ctx = new ContextContainer();
    ctx.set(SessionIdKey, "s-tool-hydrate");
    ctx.set(SandboxKey, {
      open: async () => ({
        id: "sbx_hydrate_tool",
        readBinaryFile: async ({ path }: { readonly path: string }) => files.get(path) ?? null,
        resolvePath: (path: string) => `/workspace/${path}`,
        writeBinaryFile: async ({
          content,
          path,
        }: {
          readonly content: Uint8Array;
          readonly path: string;
        }) => {
          files.set(`/workspace/${path}`, Uint8Array.from(content));
        },
      }),
      sessionId: "s-tool-hydrate",
    } as never);

    const staged = await stageToolResultMedia(
      [
        {
          content: [
            {
              output: {
                type: "content",
                value: [
                  {
                    data: { data: png.toString("base64"), type: "data" },
                    filename: "shot.png",
                    mediaType: "image/png",
                    type: "file",
                  },
                ],
              },
              toolCallId: "call-shot",
              toolName: "screenshot",
              type: "tool-result",
            },
          ],
          role: "tool",
        },
      ],
      ctx,
    );

    const serialized = JSON.parse(JSON.stringify(staged));
    const toolContent = serialized[0].content[0].output.value;
    const refUrlString = toolContent[0].data.url;
    expect(typeof refUrlString).toBe("string");
    expect(refUrlString.startsWith("eve-sandbox:")).toBe(true);

    toolContent.push({ type: "image-url", url: refUrlString });

    const hydrated = await hydrateSandboxAttachments(serialized, ctx, renderDefaultAttachment);
    const toolPart = hydrated[0]!.content[0] as {
      readonly output: {
        readonly type: string;
        readonly value: readonly Record<string, unknown>[];
      };
    };
    const fileOut = toolPart.output.value.find((part) => part.type === "file") as {
      readonly data: { readonly data: string; readonly type: string };
      readonly mediaType: string;
    };
    const imageOut = toolPart.output.value.find((part) => part.type === "image-data") as {
      readonly data: string;
      readonly mediaType: string;
    };
    expect(fileOut?.data).toEqual({ data: png.toString("base64"), type: "data" });
    expect(fileOut?.mediaType).toBe("image/png");
    expect(imageOut).toEqual({
      data: png.toString("base64"),
      mediaType: "image/png",
      type: "image-data",
    });
  });

  it("does not leak inFlight in MemoryWorld when a direct queue handler throws synchronously", async () => {
    const world = createMemoryWorld({ now: () => 990_000 });
    try {
      const handler = world.createQueueHandler!("__test_", () => {
        throw new Error("sync boom");
      });
      world.registerHandler!("__test_", handler);
      await world.queue("__test_topic", { ping: 1 });
      await world.drain();
    } finally {
      await world.close();
    }
  });

  it("treats late queue wakes on completed runs, closed streams, and purged terminal runs as clean no-ops", async () => {
    let clock = 1_000_000;
    const base = createMemoryWorld({ now: () => clock });
    try {
      let mode: "none" | "conflict" | "stream-409" | "non-binary-terminal" | "non-binary-live" =
        "none";
      const runStatus = new Map<string, string>();
      const wrappedWorld: WorldPort = {
        ...base,
        events: {
          ...base.events,
          async create(runId, data, params) {
            if (mode === "conflict" && data.eventType === "step_started") {
              const error = new Error(
                `Cannot step_started workflow run ${runId} because it has already finished with status 'completed'`,
              );
              error.name = "EntityConflictError";
              throw error;
            }
            return await base.events.create(runId, data, params);
          },
          async list(params) {
            if (mode === "non-binary-terminal" || mode === "non-binary-live") {
              const page = await base.events.list(params);
              return {
                ...page,
                data: page.data.map((event) =>
                  event.eventType === "step_started"
                    ? { ...event, eventData: { ...event.eventData, input: "purged" } }
                    : event,
                ),
              };
            }
            return await base.events.list(params);
          },
        },
        runs: {
          ...base.runs,
          async get(id, params) {
            const run = await base.runs.get(id, params);
            const override = runStatus.get(id);
            return override !== undefined ? { ...run, status: override } : run;
          },
        },
        streams: {
          ...base.streams,
          async writeMulti(runId, name, chunks) {
            if (mode === "stream-409") {
              const error = Object.assign(new Error(`Stream "${name}" is already completed`), {
                name: "StreamError",
                status: 409,
              });
              throw error;
            }
            return await base.streams.writeMulti!(runId, name, chunks);
          },
        },
      };

      const makeRuntime = () => {
        const core = createCoreAgent({
          defaultTools: false,
          model: createScriptedModel(["ok-1", "ok-2", "ok-3"]).model,
          modelContextWindowTokens: 128_000,
          name: "late-wake-agent",
        });
        return createWorldActorRuntime({
          ...core,
          now: () => clock,
          runInRequest: false,
          world: wrappedWorld,
        });
      };

      const rtConflict = makeRuntime();
      await rtConflict.deliver("s-conflict", { message: "hello" });
      mode = "conflict";
      await expect(
        rtConflict.handleQueueMessage({
          input: { eve: 1, reason: "delivery", sessionId: "s-conflict" },
        }),
      ).resolves.toBeUndefined();

      mode = "none";
      const rtStream = makeRuntime();
      await rtStream.deliver("s-stream", { message: "hello" });
      mode = "stream-409";
      await expect(
        rtStream.handleQueueMessage({
          input: { eve: 1, reason: "delivery", sessionId: "s-stream" },
        }),
      ).resolves.toBeUndefined();

      mode = "none";
      const rtNonBinary = makeRuntime();
      const firstNonBinary = createWorldActorRuntime({
        ...createCoreAgent({
          defaultTools: false,
          model: createScriptedModel(["seeded"]).model,
          modelContextWindowTokens: 128_000,
          name: "late-wake-agent",
        }),
        now: () => clock,
        world: base,
      });
      await firstNonBinary.deliver("s-purged", { message: "seed" });
      const purgedRunId = (await firstNonBinary.runIdOf("s-purged"))!;
      runStatus.set(purgedRunId, "completed");
      mode = "non-binary-terminal";
      await expect(
        rtNonBinary.handleQueueMessage({
          input: { eve: 1, reason: "backstop", sessionId: "s-purged" },
        }),
      ).resolves.toBeUndefined();

      runStatus.set(purgedRunId, "running");
      mode = "non-binary-live";
      await expect(
        makeRuntime().handleQueueMessage({
          input: { eve: 1, reason: "backstop", sessionId: "s-purged" },
        }),
      ).rejects.toThrow("Workflow event payload is not a binary eve envelope.");
    } finally {
      await base.close();
    }
  });
});
