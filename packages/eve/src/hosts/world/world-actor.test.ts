import type { LanguageModelV3StreamPart } from "@ai-sdk/provider";
import { MockLanguageModelV3 } from "ai/test";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";

import { createCoreAgent } from "#embed/core-agent.js";
import { positiveUsageOf } from "#hosts/fenced/child-sessions.js";
import { createResumableToolDriver } from "#hosts/fenced/durable-tools.js";
import { createWorldActorRuntime } from "#hosts/world/world-actor.js";
import type { WorldPort } from "#hosts/world/world-port.js";
import { createWorldAgentRuntime } from "#hosts/world/world-subagents.js";
import { defineState } from "#definitions/authoring/state.js";
import { createAgent } from "#hosts/runtime/server-runtime.js";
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
    await rt.deliver("sess-complete", { message: "hi" });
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

    await rt.end("sess-complete");
    expect(terminalEvents.map((e) => e.eventType)).toEqual(["run_completed"]);

    failNextRunCompleted = true;
    await rt.deliver("sess-best-effort", { message: "hi" });
    await expect(rt.end("sess-best-effort")).resolves.toBeDefined();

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
    await budgetRt.deliver("sess-failed-run", { message: "over budget" });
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
