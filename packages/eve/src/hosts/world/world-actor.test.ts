import { describe, expect, it } from "vitest";
import { z } from "#compiled/zod/index.js";

import { positiveUsageOf } from "#embed/core-subagents.js";
import { createBuiltinDurableDriver } from "#hosts/fenced/durable-tools.js";
import type { WorldPort } from "#hosts/world/world-port.js";
import { createWorldAgentRuntime } from "#hosts/world/world-subagents.js";
import { defineInlineAgent as defineAgent } from "#hosts/runtime/blueprint.js";
import { defineState } from "#definitions/authoring/state.js";
import { createRuntime } from "#hosts/runtime/server-runtime.js";
import { vercel } from "#hosts/runtime/world-strategy.js";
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
        event.type === "delivery.settled" ? `${event.type}:${event.data.outcome}` : event.type,
      );
    }
    expect(events).toContain("delivery.settled:failed");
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
              input: { prompt: "Try admin tool", target: "worker" },
              name: "agent",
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
              return { toolCall: { id: "try-admin", input: {}, name: "root_admin" } };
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
                input: { background: true, prompt: "Spend tokens", target: "spender" },
                name: "agent",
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
        event.type === "delivery.settled" ? `${event.type}:${event.data.outcome}` : event.type,
      );
    }
    expect(events).toContain("delivery.settled:failed");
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
          createBuiltinDurableDriver({ durable_sleep: sleepA.body }, { now: () => clock }),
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
          createBuiltinDurableDriver({ durable_sleep: sleepB.body }, { now: () => clock }),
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
          createBuiltinDurableDriver({ durable_sleep: sleepUnkeyed.body }, { now: () => clock }),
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
    const rt = createRuntime({
      agent: defineAgent({
        instructions: "Echo.",
        model: createScriptedModel(["Fast reply."]).model,
        modelContextWindowTokens: 128_000,
      }),
      sessions: vercel({ world: countedWorld }),
    });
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
});
