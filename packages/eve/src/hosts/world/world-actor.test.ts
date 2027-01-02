import type { LanguageModelV3StreamPart } from "@ai-sdk/provider";
import { MockLanguageModelV3 } from "ai/test";
import { describe, expect, it } from "vitest";
import { z } from "zod";

import { bindCoreAgentStepLifecycle, createCoreAgent } from "#embed/core-agent.js";
import { contextStorage } from "#context/container.js";
import { ContextKey } from "#context/key.js";
import { positiveUsageOf } from "#hosts/fenced/child-sessions.js";
import { createResumableToolDriver, defineResumableTool } from "#hosts/fenced/durable-tools.js";
import type { ActorAccepted } from "#hosts/fenced/fenced-actor.js";
import { createWorldActorRuntime } from "#hosts/world/world-actor.js";
import type { WorldPort } from "#hosts/world/world-port.js";
import { createWorldAgentRuntime } from "#hosts/world/world-subagents.js";
import { defineSandbox } from "#definitions/authoring/sandbox.js";
import { defineState } from "#definitions/authoring/state.js";
import { createRuntimeStepLifecycle } from "#hosts/runtime/step-lifecycle.js";
import { createAgent } from "#hosts/runtime/server-runtime.js";
import { vercel } from "#hosts/runtime/world-strategy.js";
import { defineSandboxProvider } from "#sandbox/provider.js";
import type { RuntimeSandboxRegistry } from "#sandbox/registry.js";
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
          if (name.includes("_c")) chunkProbeCalls += 1;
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

  it("does not report a posted retry as new when the local drive finishes during the post", async () => {
    const { world }: { world: WorldPort } = createSimulatedWorld({ now: () => Date.now() });
    const turnStarted = Promise.withResolvers<void>();
    const releaseTurn = Promise.withResolvers<void>();
    const retryPosted = Promise.withResolvers<void>();
    const releasePost = Promise.withResolvers<void>();
    const originalId = "original";
    const sessionId = "sess-posted-retry";
    let modelCalls = 0;
    const rt = createWorldAgentRuntime(
      {
        model: createScriptedModel(async () => {
          modelCalls += 1;
          if (modelCalls === 2) {
            turnStarted.resolve();
            await releaseTurn.promise;
          }
          return `Reply ${modelCalls}`;
        }).model,
        modelContextWindowTokens: 128_000,
        name: "posted-retry",
      },
      {
        world: {
          ...world,
          events: {
            ...world.events,
            async create(runId, data, params) {
              const result = await world.events.create(runId, data, params);
              if (data.eventType === "hook_received" && params?.resumeId === originalId) {
                retryPosted.resolve();
                await releasePost.promise;
              }
              return result;
            },
          },
        },
      },
    );
    const original = { message: "first", deliveryId: originalId };
    expect((await rt.deliver(sessionId, original)).settledTurn?.output).toBe("Reply 1");

    const active = rt.deliver(sessionId, { message: "second" });
    await turnStarted.promise;
    let accepted: ActorAccepted | undefined;
    const retry = rt.deliver(sessionId, original, {
      onAccepted(info) {
        accepted = info;
      },
    });
    try {
      await retryPosted.promise;
      releaseTurn.resolve();
      await active;
    } finally {
      releaseTurn.resolve();
      releasePost.resolve();
    }
    await retry;
    expect(accepted).toEqual({ nextLineSeq: expect.any(Number) });
    expect(modelCalls).toBe(2);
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

  it("supports selfCopy with model/reasoning overrides and inherits parent stepLifecycle for harness delegation.targets", async () => {
    const { world } = createSimulatedWorld({ now: () => Date.now() });
    const LifecycleTagKey = new ContextKey<string>("test.world-lifecycle-tag");
    const observedTags: string[] = [];
    const resolvedModels: string[] = [];
    let parentCalls = 0;

    const overrideModel = createScriptedModel([
      {
        toolCall: { id: "self-tag-1", input: {}, name: "read_tag" },
        usage: { inputTokens: 15, outputTokens: 5 },
      },
      { text: "Self copy done.", usage: { inputTokens: 10, outputTokens: 4 } },
    ]);
    const harnessWorker = createScriptedModel([
      {
        toolCall: { id: "hw-tag-1", input: {}, name: "read_tag" },
        usage: { inputTokens: 12, outputTokens: 3 },
      },
      { text: "World harness worker done.", usage: { inputTokens: 8, outputTokens: 2 } },
    ]);
    const parentModel = createScriptedModel(() => {
      parentCalls += 1;
      if (parentCalls === 1) {
        return {
          toolCall: {
            id: "spawn-self",
            input: { model: "override-model", reasoning: "high", target: "agent" },
            name: "spawn",
          },
          usage: { inputTokens: 5, outputTokens: 2 },
        };
      }
      if (parentCalls === 2) {
        return {
          toolCall: {
            id: "spawn-hw",
            input: { target: "harnessWorker" },
            name: "spawn",
          },
          usage: { inputTokens: 5, outputTokens: 2 },
        };
      }
      return { text: "World parent done.", usage: { inputTokens: 5, outputTokens: 2 } };
    });

    const readTagTool = defineTool({
      description: "Read lifecycle tag.",
      execute: async () => {
        const tag = contextStorage.getStore()?.get(LifecycleTagKey) ?? "missing";
        observedTags.push(tag);
        return tag;
      },
      inputSchema: z.object({}),
    });

    const spawnHarness = defineHarness({
      tools: {
        spawn: defineResumableTool<
          { readonly model?: string; readonly reasoning?: "high"; readonly target: string },
          { readonly name: string }
        >({
          availableInSubagents: false,
          delegation: {
            targets: {
              harnessWorker: {
                description: "World harness worker.",
                model: harnessWorker.model,
                modelContextWindowTokens: 128_000,
                tools: { read_tag: readTagTool },
              },
            },
          },
          description: "Spawn child.",
          inputSchema: z.object({
            model: z.string().optional(),
            reasoning: z.literal("high").optional(),
            target: z.string(),
          }),
          resume: (_state, ev) => ({
            done: ev.kind === "child" ? (ev.childEvents[0]?.output ?? "") : "",
          }),
          start: async ({ model, reasoning, target }, ctx) => {
            await ctx.sessions!.open(target, {
              agent: target,
              ...(model !== undefined && { model }),
              onSettle: "manual",
              ...(reasoning !== undefined && { reasoning }),
              relayApprovals: "human",
            });
            await ctx.sessions!.send(target, "Run tag check.");
            return { state: { name: target }, wait: { child: [target] } };
          },
        }),
      },
    });

    const agent = bindCoreAgentStepLifecycle(
      {
        defaultTools: false,
        harness: spawnHarness,
        model: parentModel.model,
        modelContextWindowTokens: 128_000,
        name: "world-parent",
        tools: { read_tag: readTagTool },
      },
      {
        openStep: async ({ ctx, session }) => {
          ctx.set(LifecycleTagKey, "world-parent-lifecycle");
          return {
            commit: async (next) => next,
            dispose: async () => undefined,
            session,
          };
        },
      },
    );

    const runtime = createWorldAgentRuntime(agent, {
      resolveModel: (modelId) => {
        resolvedModels.push(modelId);
        return modelId === "override-model" ? overrideModel.model : modelId;
      },
      world,
    });

    const settled = await runtime.deliver("world-self-copy-session", { message: "Go." });
    expect(settled.settledTurn?.output).toBe("World parent done.");
    expect(observedTags).toEqual(["world-parent-lifecycle", "world-parent-lifecycle"]);
    expect(resolvedModels).toContain("override-model");
    const rec = await runtime.getRecord("world-self-copy-session");
    expect(positiveUsageOf(rec)?.inputTokens).toBe(60);
  });

  it("flushes turn.started and model.started to the World stream while the model call is still in flight", async () => {
    const { world } = createSimulatedWorld({ now: () => 1_700_000_000_000 });
    const releaseModel = Promise.withResolvers<void>();
    const modelEntered = Promise.withResolvers<void>();
    const model = createScriptedModel(async () => {
      modelEntered.resolve();
      await releaseModel.promise;
      return "OK_LIVE";
    }).model;

    const runtime = createWorldAgentRuntime(
      {
        model,
        modelContextWindowTokens: 128_000,
        name: "live-model-start-agent",
      },
      { liveProgress: true, world },
    );

    const modelStartedObserved = Promise.withResolvers<void>();
    const streamAbort = new AbortController();
    const seenTypes: string[] = [];

    const delivering = runtime.deliver("sess-live-model-start", { message: "Ping" });
    await modelEntered.promise;

    const reader = (async () => {
      for await (const event of runtime.stream("sess-live-model-start", {
        follow: true,
        signal: streamAbort.signal,
      })) {
        seenTypes.push(event.type);
        if (event.type === "model.started") {
          modelStartedObserved.resolve();
        }
        if (event.type === "turn.settled") {
          streamAbort.abort();
        }
      }
    })();

    await modelStartedObserved.promise;
    expect(seenTypes).toContain("model.started");
    expect(seenTypes).not.toContain("model.settled");
    expect(seenTypes).not.toContain("turn.settled");

    releaseModel.resolve();
    const result = await delivering;
    await reader;
    expect(result.settledTurn?.output).toBe("OK_LIVE");
    expect(seenTypes).toContain("turn.settled");
  });

  it("opens openEventsChannel before acquireOrEnqueue writes and serves warm peekRecord with zero events.list RPCs", async () => {
    const baseWorld = createSimulatedWorld({ now: () => 1_700_000_000_000 })
      .world as unknown as WorldPort;
    const trace: string[] = [];
    let held = 0;
    let eventsListCalls = 0;
    const spiedWorld: WorldPort = {
      ...baseWorld,
      events: {
        ...baseWorld.events,
        create: async (runId, data, params) => {
          if (data.eventType === "step_started") {
            trace.push(`create:${held > 0 ? "ws" : "http"}`);
          }
          return await baseWorld.events.create(runId, data, params);
        },
        list: async (params) => {
          eventsListCalls += 1;
          return await baseWorld.events.list(params);
        },
      },
    };

    const { createRunIo } = await import("./world-actor-io.js");
    const sharedIo = createRunIo({ world: spiedWorld }, 11);
    const runtime = createWorldAgentRuntime(
      {
        model: createScriptedModel(["OK_1", "OK_2"]).model,
        modelContextWindowTokens: 128_000,
        name: "ws-and-peek-agent",
      },
      {
        io: sharedIo,
        openEventsChannel: () => {
          held += 1;
          trace.push("open");
          return () => {
            held -= 1;
            trace.push("release");
          };
        },
        world: spiedWorld,
      },
    );

    const turn1 = await runtime.deliver("sess-ws-warm", { message: "Turn 1" });
    expect(turn1.settledTurn?.output).toBe("OK_1");
    expect(held).toBe(0);
    expect(trace[0]).toBe("open");
    expect(
      trace.filter((entry) => entry.startsWith("create:")).every((e) => e === "create:ws"),
    ).toBe(true);

    const listCallsAfterTurn1 = eventsListCalls;
    const peeked = sharedIo.peekRecord("sess-ws-warm");
    expect(peeked?.sessionId).toBe("sess-ws-warm");
    expect(eventsListCalls).toBe(listCallsAfterTurn1);

    trace.length = 0;
    const turn2 = await runtime.deliver("sess-ws-warm", { message: "Turn 2" });
    expect(turn2.settledTurn?.output).toBe("OK_2");
    expect(held).toBe(0);
    expect(eventsListCalls).toBe(listCallsAfterTurn1);
    expect(trace[0]).toBe("open");
    expect(
      trace.filter((entry) => entry.startsWith("create:")).every((e) => e === "create:ws"),
    ).toBe(true);
  });

  it("pools openEventsChannel across warm turns, recovers from self-closed transports, and drains on close()", async () => {
    const { createEventsChannelPool } = await import("./world-actor-io.js");
    const transports = new Map<string, { id: number; refs: number; closed: boolean }>();
    let nextId = 0;
    const closedIds: number[] = [];

    const rawOpen = (runId: string) => {
      let transport = transports.get(runId);
      if (transport === undefined) {
        transport = { closed: false, id: ++nextId, refs: 0 };
        transports.set(runId, transport);
      }
      const bound = transport;
      bound.refs += 1;
      let released = false;
      return () => {
        if (released) return;
        released = true;
        if (bound.closed) return;
        bound.refs -= 1;
        if (bound.refs === 0) {
          bound.closed = true;
          closedIds.push(bound.id);
          if (transports.get(runId) === bound) transports.delete(runId);
        }
      };
    };

    const pool = createEventsChannelPool(rawOpen, { idleMs: 60_000, maxEntries: 2 });

    pool.warm("wrun_1");
    const firstTransport = transports.get("wrun_1")!;
    expect(firstTransport.refs).toBe(1);

    const rel1 = pool.acquire("wrun_1")!;
    expect(transports.get("wrun_1")).toBe(firstTransport);
    expect(firstTransport.refs).toBe(2);
    rel1();
    expect(transports.get("wrun_1")).toBe(firstTransport);
    expect(firstTransport.refs).toBe(1);
    expect(closedIds).toEqual([]);

    const rel2 = pool.acquire("wrun_1")!;
    expect(transports.get("wrun_1")).toBe(firstTransport);
    expect(firstTransport.refs).toBe(2);
    rel2();
    expect(firstTransport.refs).toBe(1);
    expect(nextId).toBe(1);

    firstTransport.closed = true;
    transports.delete("wrun_1");
    const rel3 = pool.acquire("wrun_1")!;
    const secondTransport = transports.get("wrun_1")!;
    expect(secondTransport.id).toBe(2);
    expect(secondTransport.refs).toBe(1);
    rel3();
    expect(transports.get("wrun_1")).toBe(secondTransport);
    expect(secondTransport.refs).toBe(1);

    pool.warm("wrun_2");
    pool.warm("wrun_3");
    expect(transports.has("wrun_1")).toBe(false);
    expect(closedIds).toContain(2);
    expect(transports.has("wrun_2")).toBe(true);
    expect(transports.has("wrun_3")).toBe(true);

    pool.close();
    expect(transports.size).toBe(0);
  });

  it("commits optimistic warm CAS with zero events.list RPCs and falls back cleanly on 412 InBandSupersededError", async () => {
    const baseWorld: WorldPort = createSimulatedWorld({ now: () => 1_700_000_000_000 }).world;
    let eventsListCalls = 0;
    const spiedWorld: WorldPort = {
      ...baseWorld,
      events: {
        ...baseWorld.events,
        list: async (params) => {
          eventsListCalls += 1;
          return await baseWorld.events.list(params);
        },
      },
    };

    const { createRunIo } = await import("./world-actor-io.js");
    const ioA = createRunIo({ world: spiedWorld }, 11);
    const ioB = createRunIo({ world: spiedWorld }, 11);
    const runtimeA = createWorldAgentRuntime(
      {
        model: createScriptedModel(["A1", "A2", "A3"]).model,
        modelContextWindowTokens: 128_000,
        name: "optimistic-cas-a",
      },
      { io: ioA, world: spiedWorld },
    );
    const runtimeB = createWorldAgentRuntime(
      {
        model: createScriptedModel(["B1"]).model,
        modelContextWindowTokens: 128_000,
        name: "optimistic-cas-b",
      },
      { io: ioB, world: spiedWorld },
    );

    const r1 = await runtimeA.deliver("sess-cas-opt", { message: "one" });
    expect(r1.settledTurn?.output).toBe("A1");

    const listAfterTurn1 = eventsListCalls;
    const r2 = await runtimeA.deliver("sess-cas-opt", { message: "two" });
    expect(r2.settledTurn?.output).toBe("A2");
    expect(eventsListCalls).toBe(listAfterTurn1);

    const rB = await runtimeB.deliver("sess-cas-opt", { message: "concurrent-from-b" });
    expect(rB.settledTurn?.output).toBe("B1");

    const listBeforeRecovery = eventsListCalls;
    const r3 = await runtimeA.deliver("sess-cas-opt", { message: "three-after-412" });
    expect(r3.settledTurn?.output).toBe("A3");
    expect(eventsListCalls).toBeGreaterThan(listBeforeRecovery);
  });

  it("pools world.streams.createWriteSession across warm turns with monotonic chunkSeq, closes on session end, and disposes on failure", async () => {
    const baseWorld: WorldPort = createSimulatedWorld({ now: () => 1_700_000_000_000 }).world;
    const calls: string[] = [];
    let failNextWrite = false;
    const spiedWorld: WorldPort = {
      ...baseWorld,
      streams: {
        ...baseWorld.streams,
        createWriteSession(runId, name, { writerId }) {
          calls.push(`create:${writerId.startsWith("wrtr_")}`);
          return {
            async write(chunkSeq, chunks) {
              calls.push(`write:${chunkSeq}:${chunks.length}`);
              if (failNextWrite) {
                failNextWrite = false;
                throw new Error("stream write transport broken");
              }
              const bytes = chunks.map((chunk) =>
                typeof chunk === "string" ? new TextEncoder().encode(chunk) : chunk,
              );
              if (baseWorld.streams.writeMulti !== undefined) {
                await baseWorld.streams.writeMulti(runId, name, bytes);
              } else {
                for (const chunk of bytes) await baseWorld.streams.write(runId, name, chunk);
              }
            },
            async close() {
              calls.push("close");
              await baseWorld.streams.close(runId, name);
            },
            release() {
              calls.push("release");
            },
            dispose() {
              calls.push("dispose");
            },
          };
        },
      },
    };

    const { createRunIo } = await import("./world-actor-io.js");
    const sharedIo = createRunIo({ world: spiedWorld }, 11);
    const runtime = createWorldAgentRuntime(
      {
        model: createScriptedModel(["WS_1", "WS_2"]).model,
        modelContextWindowTokens: 128_000,
        name: "stream-ws-session-agent",
      },
      { io: sharedIo, world: spiedWorld },
    );

    const t1 = await runtime.deliver("sess-stream-ws", { message: "first" });
    expect(t1.settledTurn?.output).toBe("WS_1");
    expect(calls.filter((entry) => entry === "create:true")).toHaveLength(1);
    expect(calls.some((entry) => entry.startsWith("write:0:"))).toBe(true);

    const t2 = await runtime.deliver("sess-stream-ws", { message: "second" });
    expect(t2.settledTurn?.output).toBe("WS_2");
    expect(calls.filter((entry) => entry === "create:true")).toHaveLength(1);

    calls.length = 0;
    await runtime.end("sess-stream-ws", "done");
    expect(calls).toContain("close");

    calls.length = 0;
    failNextWrite = true;
    const handle = (await sharedIo.open("sess-stream-ws-fail", true))!;
    const writer = sharedIo.createLineWriter(handle, 1, 0, 0);
    writer.put(0, JSON.stringify({ facts: [], meta: { at: "2026-01-01T00:00:00.000Z" } }));
    await expect(writer.flush()).rejects.toThrow("stream write transport broken");
    expect(calls).toContain("dispose");

    sharedIo.close();
  });

  it("delivers durably committed lines to LocalLineFeed immediately before stream write settles", async () => {
    const baseWorld: WorldPort = createSimulatedWorld({ now: () => 1_700_000_000_000 }).world;
    const gate = Promise.withResolvers<void>();
    const spiedWorld: WorldPort = {
      ...baseWorld,
      streams: {
        ...baseWorld.streams,
        write: async (runId, name, chunk) => {
          await gate.promise;
          return await baseWorld.streams.write(runId, name, chunk);
        },
        writeMulti:
          baseWorld.streams.writeMulti === undefined
            ? undefined
            : async (runId, name, chunks) => {
                await gate.promise;
                return await baseWorld.streams.writeMulti!(runId, name, chunks);
              },
      },
    };

    const { createRunIo } = await import("./world-actor-io.js");
    const io = createRunIo({ world: spiedWorld }, 11);
    const handle = (await io.open("sess-local-feed-immediate", true))!;
    io.beginLocalFeed(handle, 1, 0);
    const writer = io.createLineWriter(handle, 1, 0, 0);
    const abort = new AbortController();
    const iter = io
      .readStream(handle, { follow: true, signal: abort.signal, startIndex: 0 })
      [Symbol.asyncIterator]();

    const line = JSON.stringify({ facts: [], meta: { at: "2026-01-01T00:00:00.000Z" } });
    writer.put(0, line, true);

    const received = await iter.next();
    expect(received.done).toBe(false);
    expect(received.value?.seq).toBe(0);
    expect(received.value?.json).toBe(line);

    gate.resolve(undefined);
    await writer.flush();
    abort.abort();
    await iter.return(undefined);
    io.close();
  });

  it("reuses io.peekRecord in lines() to avoid a duplicate events.list RPC on warm shared RunIo", async () => {
    const baseWorld: WorldPort = createSimulatedWorld({ now: () => 1_700_000_000_000 }).world;
    let eventsListCalls = 0;
    const spiedWorld: WorldPort = {
      ...baseWorld,
      events: {
        ...baseWorld.events,
        list: async (params) => {
          eventsListCalls += 1;
          return await baseWorld.events.list(params);
        },
      },
    };

    const { createRunIo } = await import("./world-actor-io.js");
    const sharedIo = createRunIo({ world: spiedWorld }, 11);
    const writerRuntime = createWorldAgentRuntime(
      {
        model: createScriptedModel(["Hello"]).model,
        modelContextWindowTokens: 128_000,
        name: "peek-lines-agent",
      },
      { agentKey: "agent-a", io: sharedIo, world: spiedWorld },
    );
    await writerRuntime.deliver("sess-peek-lines", { message: "hi" });

    const readerRuntime = createWorldAgentRuntime(
      {
        model: createScriptedModel([]).model,
        modelContextWindowTokens: 128_000,
        name: "peek-lines-agent",
      },
      { agentKey: "agent-a", io: sharedIo, world: spiedWorld },
    );
    const listsBefore = eventsListCalls;
    const collected: unknown[] = [];
    for await (const entry of readerRuntime.lines("sess-peek-lines", {
      follow: false,
      startIndex: 0,
    })) {
      collected.push(entry);
    }
    expect(collected.length).toBeGreaterThan(0);
    expect(eventsListCalls).toBe(listsBefore);
  });

  it("stores all history chunks in a single append-only stream, hydrates cold history in 1 getChunks RPC, and falls back to legacy per-chunk streams", async () => {
    const baseWorld: WorldPort = createSimulatedWorld({ now: () => 1_700_000_000_000 }).world;
    const writtenChunkStreams = new Set<string>();
    const getChunksNames: string[] = [];
    const spiedWorld: WorldPort = {
      ...baseWorld,
      streams: {
        ...baseWorld.streams,
        getChunks: async (runId, name, opts) => {
          getChunksNames.push(name);
          return await baseWorld.streams.getChunks(runId, name, opts);
        },
        write: async (runId, name, chunk) => {
          if (name.endsWith("_c") || name.includes("_c_")) writtenChunkStreams.add(name);
          return await baseWorld.streams.write(runId, name, chunk);
        },
        writeMulti:
          baseWorld.streams.writeMulti === undefined
            ? undefined
            : async (runId, name, chunks) => {
                if (name.endsWith("_c") || name.includes("_c_")) writtenChunkStreams.add(name);
                return await baseWorld.streams.writeMulti!(runId, name, chunks);
              },
      },
    };

    const rt1 = createWorldAgentRuntime(
      {
        model: createScriptedModel(() => "ok").model,
        modelContextWindowTokens: 128_000,
        name: "single-chunk-stream",
      },
      { world: spiedWorld },
    );
    for (let turn = 1; turn <= 24; turn += 1) {
      await rt1.deliver("sess-single-c", { message: `m${turn}` });
    }
    expect(writtenChunkStreams.size).toBe(1);
    const [onlyStream] = [...writtenChunkStreams];
    expect(onlyStream?.endsWith("_c")).toBe(true);

    getChunksNames.length = 0;
    const rt2 = createWorldAgentRuntime(
      {
        model: createScriptedModel([]).model,
        modelContextWindowTokens: 128_000,
        name: "single-chunk-stream",
      },
      { world: spiedWorld },
    );
    const coldHistory = await rt2.history("sess-single-c");
    expect(coldHistory).toHaveLength(48);
    expect(getChunksNames).toEqual([onlyStream]);

    const { createRunIo } = await import("./world-actor-io.js");
    const legacyIo = createRunIo({ world: spiedWorld }, 11);
    const handle = (await legacyIo.open("sess-legacy-c", true))!;
    const legacyKey = "eve:chunk:legacy123";
    const legacyStream = `strm_${handle.runId.slice("wrun_".length)}_c_${await handle.cipher.name(legacyKey)}`;
    const sealedLegacy = await handle.cipher.seal(
      new TextEncoder().encode(JSON.stringify("legacy-chunk-value")),
      legacyKey,
    );
    await spiedWorld.streams.write(handle.runId, legacyStream, sealedLegacy);
    const readLegacy = await handle.chunks.get(legacyKey);
    expect(readLegacy?.value).toBe("legacy-chunk-value");
    legacyIo.close();
  });

  it("reuses the parent's live sandbox without calling defineSandbox for sandbox='shared' children on WorldActor", async () => {
    const { world } = createSimulatedWorld({ now: () => Date.now() });
    const selectorCalls: { readonly metadata?: unknown; readonly sessionId: string }[] = [];
    const endedSandboxIds: string[] = [];
    const filesBySandboxId = new Map<string, Map<string, string>>();
    let nextSandboxId = 0;

    const streamOf = (text: string) =>
      new ReadableStream<Uint8Array>({
        start(controller) {
          if (text.length > 0) controller.enqueue(new TextEncoder().encode(text));
          controller.close();
        },
      });
    const makeConnection = (sandboxId: string) => ({
      close: async () => undefined,
      spawn: async (request: { readonly args?: readonly string[]; readonly command: string }) => {
        const files = filesBySandboxId.get(sandboxId) ?? new Map<string, string>();
        filesBySandboxId.set(sandboxId, files);
        const fullCmd = [request.command, ...(request.args ?? [])].join(" ");
        let stdout: string;
        if (fullCmd.includes("write")) {
          files.set("/workspace/marker.txt", "from-parent");
          stdout = "written";
        } else {
          stdout = files.get("/workspace/marker.txt") ?? "missing";
        }
        return {
          exitCode: Promise.resolve(0),
          kill: async () => undefined,
          stderr: streamOf(""),
          stdout: streamOf(stdout),
          wait: async () => 0,
        };
      },
    });

    const provider = defineSandboxProvider({
      environment: () => ({
        onSessionEnd: async (_ctx, state) => {
          const id = (state as { readonly sandboxId: string }).sandboxId;
          endedSandboxIds.push(id);
          filesBySandboxId.delete(id);
        },
        prepare: async () => ({ prepared: true }),
        resume: async (_ctx, _artifact, state) =>
          makeConnection((state as { readonly sandboxId: string }).sandboxId) as never,
        start: async () => {
          nextSandboxId += 1;
          const sandboxId = `sb-${nextSandboxId}`;
          filesBySandboxId.set(sandboxId, new Map());
          return {
            connection: makeConnection(sandboxId) as never,
            state: { sandboxId },
          };
        },
      }),
      name: "mem-world-shared",
    });
    const env = provider.environment();
    const selector = defineSandbox(async (ctx) => {
      selectorCalls.push({ metadata: ctx.child?.metadata, sessionId: ctx.session.id });
      return await env.open();
    });
    const registry: RuntimeSandboxRegistry = {
      sandbox: {
        definition: {
          environment: env,
          kind: "independent",
          logicalPath: "agent/sandbox.ts",
          revisionHash: "rev-1",
          selector,
          sourceId: "agent/sandbox.ts",
          sourceKind: "module",
        },
        workspaceResourceRoot: { logicalPath: "", rootEntries: [] },
      },
    };

    let sharedRead: string | undefined;
    let isolatedRead: string | undefined;
    let parentReadAfterChildClose: string | undefined;
    let parentStep = 0;

    const childModel = createScriptedModel([
      { toolCall: { id: "child-read-1", input: { mode: "shared" }, name: "read_marker" } },
      "Shared child done.",
      { toolCall: { id: "child-read-2", input: { mode: "isolated" }, name: "read_marker" } },
      "Isolated child done.",
    ]);
    const parentModel = createScriptedModel(() => {
      parentStep += 1;
      if (parentStep === 1) {
        return { toolCall: { id: "p-write", input: {}, name: "write_marker" } };
      }
      if (parentStep === 2) {
        return {
          toolCall: {
            id: "p-shared",
            input: { mode: "shared", name: "reviewer" },
            name: "spawn",
          },
        };
      }
      if (parentStep === 3) {
        return {
          toolCall: {
            id: "p-isolated",
            input: { mode: "isolated", name: "runner" },
            name: "spawn",
          },
        };
      }
      if (parentStep === 4) {
        return { toolCall: { id: "p-verify", input: { mode: "parent" }, name: "read_marker" } };
      }
      return "All sandbox checks passed.";
    });

    const spawnHarness = defineHarness({
      tools: {
        spawn: defineResumableTool<
          { readonly mode: "isolated" | "shared"; readonly name: string },
          { readonly name: string }
        >({
          availableInSubagents: false,
          description: "Spawn inherited child with sandbox mode.",
          inputSchema: z.object({ mode: z.enum(["shared", "isolated"]), name: z.string() }),
          resume: async (state, ev, ctx) => {
            await ctx.sessions!.close(state.name);
            return { done: ev.kind === "child" ? (ev.childEvents[0]?.output ?? "") : "" };
          },
          start: async ({ mode, name }, ctx) => {
            await ctx.sessions!.open(name, {
              displayName: name,
              inherit: "parent",
              metadata: { driveMode: mode },
              model: "child-model",
              onSettle: "manual",
              relayApprovals: "human",
              sandbox: mode,
            });
            await ctx.sessions!.send(name, "Read marker.");
            return { state: { name }, wait: { child: [name] } };
          },
        }),
      },
    });

    const lifecycle = createRuntimeStepLifecycle();
    const stepLifecycle = lifecycle.bindNode({
      agentId: "world-shared-sandbox-parent",
      agentName: "world-shared-sandbox-parent",
      nodeId: "root",
      sandbox: async () => ({
        registry,
        template: {
          preparedArtifacts: () => ({
            entries: [
              {
                artifact: { prepared: true },
                nodeId: "root",
                providerName: "mem-world-shared",
                sourceRevision: "rev-1",
              },
            ],
            kind: "eve-sandbox-prepared-artifacts",
            version: 2,
          }),
        },
      }),
    });

    const agent = bindCoreAgentStepLifecycle(
      {
        defaultTools: false,
        harness: spawnHarness,
        model: parentModel.model,
        modelContextWindowTokens: 128_000,
        name: "world-shared-sandbox-parent",
        tools: {
          read_marker: defineTool({
            description: "Read /workspace/marker.txt.",
            execute: async ({ mode }: { readonly mode: string }, ctx) => {
              const sb = await ctx.getSandbox();
              const text = (await sb.run({ command: "read" })).stdout;
              if (mode === "shared") sharedRead = text;
              else if (mode === "isolated") isolatedRead = text;
              else parentReadAfterChildClose = text;
              return text;
            },
            inputSchema: z.object({ mode: z.string() }),
          }),
          write_marker: defineTool({
            description: "Write /workspace/marker.txt.",
            execute: async (_input, ctx) => {
              const sb = await ctx.getSandbox();
              return (await sb.run({ command: "write" })).stdout;
            },
            inputSchema: z.object({}),
          }),
        },
      },
      stepLifecycle,
    );

    const runtime = createWorldAgentRuntime(agent, {
      resolveModel: (modelId) => (modelId === "child-model" ? childModel.model : modelId),
      world,
    });

    try {
      const settled = await runtime.deliver("world-shared-sb-1", {
        message: "Run shared and isolated checks.",
      });
      expect(settled.settledTurn?.output).toBe("All sandbox checks passed.");
      expect(selectorCalls).toEqual([
        { metadata: undefined, sessionId: "world-shared-sb-1" },
        { metadata: { driveMode: "isolated" }, sessionId: "world-shared-sb-1::sub::runner" },
      ]);
      expect(sharedRead).toBe("from-parent");
      expect(isolatedRead).toBe("missing");
      expect(parentReadAfterChildClose).toBe("from-parent");
      expect(endedSandboxIds).toEqual(["sb-2"]);
    } finally {
      await lifecycle.close();
    }
  });

  it("pre-arms LocalLineFeed during deliverAttached so concurrent readStream skips world.streams.get", async () => {
    const baseWorld: WorldPort = createSimulatedWorld({ now: () => 1_700_000_000_000 }).world;
    let delayCreate: Promise<void> | undefined;
    let streamsGetCalls = 0;
    const spiedWorld: WorldPort = {
      ...baseWorld,
      events: {
        ...baseWorld.events,
        create: async (runId, data, params) => {
          if (delayCreate !== undefined && data.eventType === "step_started") {
            const gate = delayCreate;
            delayCreate = undefined;
            await gate;
          }
          return await baseWorld.events.create(runId, data, params);
        },
      },
      streams: {
        ...baseWorld.streams,
        get: async (runId, name, startIndex) => {
          streamsGetCalls += 1;
          return await baseWorld.streams.get(runId, name, startIndex);
        },
      },
    };

    const { createRunIo } = await import("./world-actor-io.js");
    const sharedIo = createRunIo({ world: spiedWorld }, 11);
    const runtime = createWorldAgentRuntime(
      {
        model: createScriptedModel(["Turn 1 reply", "Turn 2 reply"]).model,
        modelContextWindowTokens: 128_000,
        name: "prearm-local-feed",
      },
      { io: sharedIo, liveProgress: false, world: spiedWorld },
    );
    const turn1 = await runtime.deliver("sess-prearm", { message: "first" });
    expect(turn1.settledTurn?.output).toBe("Turn 1 reply");
    const startIndex = (await runtime.getRecord("sess-prearm"))?.nextLineSeq ?? 0;
    expect(startIndex).toBeGreaterThan(0);

    streamsGetCalls = 0;
    const acquireGate = Promise.withResolvers<void>();
    delayCreate = acquireGate.promise;

    const deliverPromise = runtime.deliver("sess-prearm", { message: "second" });
    await Promise.resolve();

    const streamAbort = new AbortController();
    const receivedTypes: string[] = [];
    const reading = (async () => {
      for await (const event of runtime.stream("sess-prearm", {
        follow: true,
        signal: streamAbort.signal,
        startIndex,
      })) {
        receivedTypes.push(event.type);
        if (event.type === "turn.settled") {
          streamAbort.abort();
          break;
        }
      }
    })();

    await new Promise((resolve) => setTimeout(resolve, 15));
    expect(streamsGetCalls).toBe(0);
    acquireGate.resolve(undefined);

    const [turn2] = await Promise.all([deliverPromise, reading]);
    expect(turn2.settledTurn?.output).toBe("Turn 2 reply");
    expect(receivedTypes).toContain("turn.settled");
    expect(streamsGetCalls).toBe(0);
    sharedIo.close();
  });

  it("falls through to world.streams.get when pre-armed deliverAttached fails or does not acquire", async () => {
    const baseWorld: WorldPort = createSimulatedWorld({ now: () => 1_700_000_000_000 }).world;
    let failStepWrite = false;
    let delayStepWrite: Promise<void> | undefined;
    let streamsGetCalls = 0;
    const spiedWorld: WorldPort = {
      ...baseWorld,
      events: {
        ...baseWorld.events,
        create: async (runId, data, params) => {
          if (data.eventType === "step_started") {
            if (delayStepWrite !== undefined) {
              const gate = delayStepWrite;
              delayStepWrite = undefined;
              await gate;
            }
            if (failStepWrite) {
              failStepWrite = false;
              throw new Error("simulated acquire failure");
            }
          }
          return await baseWorld.events.create(runId, data, params);
        },
      },
      streams: {
        ...baseWorld.streams,
        get: async (runId, name, startIndex) => {
          streamsGetCalls += 1;
          return await baseWorld.streams.get(runId, name, startIndex);
        },
      },
    };

    const { createRunIo } = await import("./world-actor-io.js");
    const sharedIo = createRunIo({ world: spiedWorld }, 11);
    const runtime = createWorldAgentRuntime(
      {
        model: createScriptedModel(["Turn 1"]).model,
        modelContextWindowTokens: 128_000,
        name: "prearm-fallback",
      },
      { io: sharedIo, world: spiedWorld },
    );
    await runtime.deliver("sess-prearm-fail", { message: "first" });
    const startIndex = (await runtime.getRecord("sess-prearm-fail"))?.nextLineSeq ?? 0;

    streamsGetCalls = 0;
    const gate = Promise.withResolvers<void>();
    delayStepWrite = gate.promise;
    failStepWrite = true;

    const failedDeliver = runtime.deliver("sess-prearm-fail", { message: "second" });
    await Promise.resolve();

    const abort = new AbortController();
    const reading = (async () => {
      for await (const _event of runtime.stream("sess-prearm-fail", {
        follow: true,
        signal: abort.signal,
        startIndex,
      })) {
        break;
      }
    })();

    await new Promise((resolve) => setTimeout(resolve, 15));
    expect(streamsGetCalls).toBe(0);
    gate.resolve(undefined);
    await expect(failedDeliver).rejects.toThrow("simulated acquire failure");
    await expect.poll(() => streamsGetCalls, { timeout: 1000 }).toBeGreaterThan(0);

    abort.abort();
    await reading;
    sharedIo.close();
  });

  it("persists tool-stub sequence state across WorldActor runtimes and verifies via registered reader", async () => {
    const { STUB_STATE_CONTEXT_KEY } = await import("#context/key-names.js");
    const { registerToolStubVerificationReader } = await import("#execution/hosts.js");
    const { createEmbeddedRuntime } = await import("#hosts/runtime/channel-route.js");
    const { getRuntimeBackend } = await import("#hosts/runtime/internal.js");
    const { createServerAgent } = await import("#hosts/runtime/server-runtime.js");
    const { readToolStubVerification } = await import("#hosts/runtime/workflow-tool-stubs.js");
    const { vercel } = await import("#hosts/runtime/world-strategy.js");

    const { world } = createSimulatedWorld({ now: () => 1_700_000_000_000 });
    const makeAgent = () => {
      let step = 0;
      const model = createScriptedModel((req) => {
        const last = req.prompt.at(-1);
        if (last?.role === "tool") {
          return `saw:${JSON.stringify(last.content)}`;
        }
        step += 1;
        return {
          toolCalls: [{ id: `call-${step}`, input: { label: "a" }, name: "probe" }],
        };
      }).model;
      return createServerAgent(
        {
          instructions: "Call probe.",
          model,
          modelContextWindowTokens: 128_000,
          name: "world-stubs-agent",
          tools: {
            probe: defineTool({
              description: "Probe tool.",
              execute: async () => "real-output",
              inputSchema: z.object({ label: z.string() }),
            }),
          },
        },
        { storage: vercel({ world }) },
      );
    };

    const eveA = makeAgent();
    const eveB = makeAgent();
    const backendB = getRuntimeBackend(eveB);
    const unregister = registerToolStubVerificationReader(async (sessionId) => {
      const record = await backendB.readRecord(sessionId, { fresh: true });
      if (record === undefined) return undefined;
      const persisted = record.harnessState?.[STUB_STATE_CONTEXT_KEY] as
        | { readonly failure?: string; readonly matchedRuleIds: readonly string[] }
        | undefined;
      return {
        error: persisted?.failure ?? null,
        matchedRuleIds: persisted?.matchedRuleIds ?? [],
      };
    });

    try {
      const runtimeA = createEmbeddedRuntime(eveA);
      const runtimeB = createEmbeddedRuntime(eveB);
      const created = await runtimeA.createSession({
        adapter: { kind: "http" },
        auth: null,
        input: {},
        toolStubs: {
          rules: [
            {
              id: "probe-seq",
              outcomes: [{ response: 0 }, { response: 1 }],
              tool: "probe",
            },
          ],
          token: "world-stub-token",
        },
      });
      const turn1 = await runtimeA.dispatchSession({
        command: { auth: null, kind: "send", payload: { message: "turn 1" } },
        sessionId: created.sessionId,
      });
      expect(turn1.status).toBe("accepted");
      const turn1Events: unknown[] = [];
      for await (const event of eveA.session(created.sessionId).stream({ follow: true })) {
        turn1Events.push(event);
        if (event.type === "turn.settled") break;
      }
      expect(JSON.stringify(turn1Events)).toContain('"output":0');

      const turn2 = await runtimeB.dispatchSession({
        command: { auth: null, kind: "send", payload: { message: "turn 2" } },
        sessionId: created.sessionId,
      });
      expect(turn2.status).toBe("accepted");
      const turn2Events: unknown[] = [];
      for await (const event of eveB.session(created.sessionId).stream({ follow: true })) {
        turn2Events.push(event);
        if (
          event.type === "turn.settled" &&
          turn2Events.filter((e) => (e as { type?: string }).type === "turn.settled").length === 2
        ) {
          break;
        }
      }
      expect(JSON.stringify(turn2Events)).toContain('"output":1');

      const verified = await readToolStubVerification(created.sessionId);
      expect(verified).toEqual({ error: null, matchedRuleIds: ["probe-seq"] });
      expect(await readToolStubVerification("ch_eve_missing")).toBeUndefined();
    } finally {
      unregister();
      await eveA.close();
      await eveB.close();
    }
  });

  it("unifies readRecord freshness and rejects missing or cross-Lambda-ended send without a pre-check", async () => {
    const { createEmbeddedRuntime } = await import("#hosts/runtime/channel-route.js");
    const { getRuntimeBackend } = await import("#hosts/runtime/internal.js");
    const { createServerAgent } = await import("#hosts/runtime/server-runtime.js");
    const { vercel } = await import("#hosts/runtime/world-strategy.js");

    const baseWorld = createSimulatedWorld({ now: () => 1_700_000_000_000 }).world;
    let eventsListCalls = 0;
    const spiedWorld: WorldPort = {
      ...baseWorld,
      events: {
        ...baseWorld.events,
        list: async (params) => {
          eventsListCalls += 1;
          return await baseWorld.events.list(params);
        },
      },
    };
    const makeAgent = () =>
      createServerAgent(
        {
          instructions: "Answer briefly.",
          model: createScriptedModel(["Reply 1", "Reply 2"]).model,
          modelContextWindowTokens: 128_000,
          name: "read-record-agent",
        },
        { storage: vercel({ world: spiedWorld }) },
      );

    const eveA = makeAgent();
    const eveB = makeAgent();
    try {
      const runtimeA = createEmbeddedRuntime(eveA);
      const runtimeB = createEmbeddedRuntime(eveB);
      const backendA = getRuntimeBackend(eveA);

      const missing = await runtimeA.dispatchSession({
        command: { auth: null, kind: "send", payload: { message: "nope" } },
        sessionId: "ch_eve_nonexistent",
      });
      expect(missing).toEqual({ status: "session_not_active" });
      expect(await backendA.readRecord("ch_eve_nonexistent")).toBeUndefined();

      const created = await runtimeA.createSession({
        adapter: { kind: "http" },
        auth: null,
        input: { message: "hello" },
      });
      for await (const event of created.events) {
        if (event.type === "turn.settled") break;
      }

      const listsAfterTurn1 = eventsListCalls;
      expect((await backendA.readRecord(created.sessionId))?.sessionId).toBe(created.sessionId);
      expect(eventsListCalls).toBe(listsAfterTurn1);

      expect((await backendA.readRecord(created.sessionId, { fresh: true }))?.sessionId).toBe(
        created.sessionId,
      );
      expect(eventsListCalls).toBeGreaterThan(listsAfterTurn1);

      const ended = await runtimeB.dispatchSession({
        command: { deliveryId: "reset-remote-1", kind: "reset", reason: "done" },
        sessionId: created.sessionId,
      });
      expect(ended.status).toBe("reset");

      const afterRemoteEnd = await runtimeA.dispatchSession({
        command: { auth: null, kind: "send", payload: { message: "too late" } },
        sessionId: created.sessionId,
      });
      expect(afterRemoteEnd).toEqual({ status: "session_not_active" });
    } finally {
      await eveA.close();
      await eveB.close();
    }
  });

  it("skips hooks.getByToken on knownNew session creation and recovers cleanly from HookConflictError", async () => {
    const { createEmbeddedRuntime } = await import("#hosts/runtime/channel-route.js");
    const { createServerAgent } = await import("#hosts/runtime/server-runtime.js");
    const { vercel } = await import("#hosts/runtime/world-strategy.js");
    const { createRunIo } = await import("./world-actor-io.js");

    const baseWorld = createSimulatedWorld({ now: () => 1_700_000_000_000 }).world;
    let getByTokenCalls = 0;
    const spiedWorld: WorldPort = {
      ...baseWorld,
      hooks: {
        ...baseWorld.hooks,
        getByToken: async (token) => {
          getByTokenCalls += 1;
          return await baseWorld.hooks.getByToken(token);
        },
      },
    };

    const eve = createServerAgent(
      {
        instructions: "Answer briefly.",
        model: createScriptedModel(["Created inline", "Seeded reply"]).model,
        modelContextWindowTokens: 128_000,
        name: "known-new-agent",
      },
      { storage: vercel({ world: spiedWorld }) },
    );
    try {
      const runtime = createEmbeddedRuntime(eve);

      const inline = await runtime.createSession({
        adapter: { kind: "http" },
        auth: null,
        input: { message: "hello inline" },
      });
      for await (const event of inline.events) {
        if (event.type === "turn.settled") break;
      }
      expect(getByTokenCalls).toBe(0);

      const seeded = await runtime.createSession({
        adapter: { kind: "http" },
        auth: null,
        input: {},
      });
      expect(seeded.claimedContinuation).toBe(true);
      expect(getByTokenCalls).toBe(0);

      const io1 = createRunIo({ world: spiedWorld }, 11);
      const io2 = createRunIo({ world: spiedWorld }, 11);
      const winner = (await io1.open("sess-known-new-race", true, { knownNew: true }))!;
      const contender = (await io2.open("sess-known-new-race", true, { knownNew: true }))!;
      expect(contender.runId).toBe(winner.runId);
      expect(getByTokenCalls).toBe(0);
      io1.close();
      io2.close();
    } finally {
      await eve.close();
    }
  });
});
