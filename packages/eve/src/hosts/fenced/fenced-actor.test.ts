import { describe, expect, it, vi } from "vitest";
import { z } from "#compiled/zod/index.js";

import { createCoreAgent } from "#embed/core-agent.js";
import { createBuiltinDurableDriver } from "#hosts/fenced/durable-tools.js";
import { createDurableSleepTool } from "#testing/workflow-fixtures/durable-sleep-tool.js";
import { createFencedActorRuntime, type FencedActorRuntime } from "#hosts/fenced/fenced-actor.js";
import {
  deleteHistoryChunks,
  loadHistoryChunks,
  saveHistoryChunks,
  type SessionRecord,
} from "#hosts/fenced/session-record.js";
import { anchorToTurn, createUserMessage, type HarnessModelMessage } from "#harness/messages.js";
import { createMemoryStorage, type SessionStorage } from "#hosts/fenced/storage.js";
import { SessionStreamWriteError } from "#harness/session-stream-write-error.js";
import { createScriptedModel } from "#testing/scripted-model.js";
import { defineState } from "#definitions/authoring/state.js";
import { defineHarness } from "#shared/harness-definition.js";
import { defineTool } from "#tools/definition.js";

async function untilQueued(actor: FencedActorRuntime, sessionId: string, count: number) {
  for (let tries = 0; tries < 500; tries += 1) {
    if ((await actor.getRecord(sessionId))?.pendingInputs.length === count) return;
    await new Promise((resolve) => setImmediate(resolve));
  }
  throw new Error(`Session "${sessionId}" never queued ${count} input(s).`);
}

async function untilReleased(
  actor: FencedActorRuntime,
  sessionId: string,
): Promise<SessionRecord | undefined> {
  for (let tries = 0; tries < 500; tries += 1) {
    const record = await actor.getRecord(sessionId);
    if (record?.ownerId === undefined) return record;
    await new Promise((resolve) => setImmediate(resolve));
  }
  throw new Error(`Session "${sessionId}" never released its lease.`);
}

describe("FencedActor + chunked SessionRecord", () => {
  it("persists approval pauses, defineState, and content-addressed history chunks across actor runtime instances", async () => {
    const storage = createMemoryStorage();
    const visits = defineState<number>("actor-visits-mem", () => 0);

    let call = 0;
    const makeModel = () =>
      createScriptedModel(() => {
        call += 1;
        return call === 1
          ? { toolCall: { id: "tc-1", input: { note: "hello" }, name: "record_visit" } }
          : `Done on call ${call} (visits=${visits.get()})`;
      }).model;

    const makeAgent = () =>
      createCoreAgent({
        harness: defineHarness({
          instructions: async (_ctx, below) => [...(await below()), `visits=${visits.get()}`],
        }),
        instructions: "Durable assistant.",
        model: makeModel(),
        modelContextWindowTokens: 128_000,
        name: "mem-actor-agent",
        tools: {
          record_visit: defineTool({
            approval: () => "user-approval",
            description: "Record a visit.",
            execute: async ({ note }) => {
              visits.update((n) => n + 1);
              return { note, visits: visits.get() };
            },
            inputSchema: z.object({ note: z.string() }),
          }),
        },
      });

    const core1 = makeAgent();
    const actor1 = createFencedActorRuntime({
      agent: core1.agent,
      capabilities: { requestInput: true },
      resolveModel: core1.resolveModel,
      storage,
      tools: core1.tools,
    });

    const first = await actor1.deliver("sess-mem-1", { message: "Record my visit" });
    expect(first.status).toBe("parked");
    expect(first.openInteractionIds).toHaveLength(1);
    expect(first.fence).toBe(1);
    const interactionId = first.openInteractionIds[0]!;

    const core2 = makeAgent();
    const beforeViews: (string | undefined)[] = [];
    const actor2 = createFencedActorRuntime({
      agent: core2.agent,
      capabilities: { requestInput: true },
      onEvent(_sessionId, publication, _messages, context) {
        if (Array.isArray(publication)) {
          beforeViews.push(context?.beforeView.interactions[interactionId]?.status);
        }
      },
      resolveModel: core2.resolveModel,
      storage,
      tools: core2.tools,
    });

    const second = await actor2.deliver("sess-mem-1", {
      answers: [
        {
          deliveryId: "d-1",
          interactionId,
          optionId: "approve",
          responseId: "r-1",
        },
      ],
      deliveries: [{ deliveryId: "d-1", parts: [] }],
    });
    expect(second.status).toBe("idle");
    expect(second.fence).toBe(2);
    expect(second.settledTurn?.output).toBe("Done on call 2 (visits=1)");
    expect(beforeViews[0]).toBe("open");

    const record = await actor2.getRecord("sess-mem-1");
    expect(record?.historyChunkIds.length).toBeGreaterThan(0);
    expect(record?.serializedContext?.["actor-visits-mem"]).toBe(1);
  });

  it("enqueues concurrent deliveries into the durable mailbox when another owner holds an active lease", async () => {
    const storage = createMemoryStorage();
    let clock = 1_000;
    const core = createCoreAgent({
      instructions: "Echo.",
      model: createScriptedModel((_opts, n) => `Reply ${n}`).model,
      modelContextWindowTokens: 128_000,
      name: "fenced-concurrency",
    });

    const actorA = createFencedActorRuntime({
      agent: core.agent,
      leaseMs: 10_000,
      now: () => clock,
      ownerId: "owner-A",
      resolveModel: core.resolveModel,
      storage,
      tools: core.tools,
    });
    const actorB = createFencedActorRuntime({
      agent: core.agent,
      leaseMs: 10_000,
      now: () => clock,
      ownerId: "owner-B",
      resolveModel: core.resolveModel,
      storage,
      tools: core.tools,
    });

    await actorA.deliver("sess-concurrent", { message: "Turn 1" });
    const rec = await actorA.getRecord("sess-concurrent");
    const entry = await storage.get("session:sess-concurrent");
    await storage.cas(
      "session:sess-concurrent",
      entry!.version,
      JSON.stringify({
        ...rec!,
        leaseExpiresAt: clock + 10_000,
        ownerId: "owner-A",
      }),
    );

    const queued = await actorB.deliver("sess-concurrent", { message: "Queued while busy" });
    expect(queued.queuedOnly).toBe(true);
    expect(queued.status).toBe("running");

    clock += 15_000;
    const drained = await actorB.wake("sess-concurrent");
    expect(drained?.queuedOnly).toBe(false);
    expect(drained?.status).toBe("idle");
    expect(drained?.settledTurn?.output).toBe("Reply 2");
  });

  it("steers a same-owner generation that has not answered yet with a second deliver() and answers both callers", async () => {
    const storage = createMemoryStorage();
    let inFlight = 0;
    let maxInFlight = 0;
    let calls = 0;
    let firstStarted!: () => void;
    const firstEntered = new Promise<void>((r) => (firstStarted = r));

    const { model } = createScriptedModel(async (options) => {
      calls += 1;
      const n = calls;
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      try {
        if (n === 1) {
          firstStarted();
          await new Promise((resolve) => options.abortSignal?.addEventListener("abort", resolve));
        }
        return `Reply ${n}`;
      } finally {
        inFlight -= 1;
      }
    });

    const core = createCoreAgent({
      instructions: "Serialize.",
      model,
      modelContextWindowTokens: 128_000,
      name: "same-owner-serial",
    });
    const actor = createFencedActorRuntime({
      agent: core.agent,
      ownerId: "same-owner",
      resolveModel: core.resolveModel,
      storage,
      tools: core.tools,
    });

    const firstPromise = actor.deliver("sess-serial", { message: "First" });
    await firstEntered;

    const secondPromise = actor.deliver("sess-serial", { message: "Second" });

    const [first, second] = await Promise.all([firstPromise, secondPromise]);
    expect(first.queuedOnly).toBe(false);
    expect(first.fence).toBe(1);
    expect(first.settledTurn?.output).toBe("Reply 2");
    expect(second.queuedOnly).toBe(false);
    expect(second.fence).toBe(1);
    expect(second.status).toBe("idle");
    expect(second.settledTurn?.output).toBe("Reply 2");
    expect(first.deliveryId).not.toBe(second.deliveryId);
    expect(calls).toBe(2);
    expect(maxInFlight).toBe(1);
    const record = await actor.getRecord("sess-serial");
    const history = await loadHistoryChunks(storage, record!.historyChunkIds);
    expect(history.map((message) => message.role)).toEqual(["user", "user", "assistant"]);
    expect(JSON.stringify(history)).not.toContain("Reply 1");
  });

  it("preserves a concurrent deliver() arriving during wake() when pendingInputs was empty", async () => {
    const storage = createMemoryStorage();
    let clock = 1_000;
    let calls = 0;
    let wakeEntered!: () => void;
    let releaseWake!: () => void;
    const wakeInFlight = new Promise<void>((r) => (wakeEntered = r));
    const wakeGate = new Promise<void>((r) => (releaseWake = r));

    const { model } = createScriptedModel(async () => {
      calls += 1;
      const n = calls;
      if (n === 1) {
        return { toolCall: { id: "sleep-call", input: { ms: 2_000 }, name: "sleep" } };
      }
      if (n === 2) {
        wakeEntered();
        await wakeGate;
      }
      return `Reply ${n}`;
    });

    const sleepTool = createDurableSleepTool();
    const core = createCoreAgent({
      instructions: "Sleep then answer.",
      model,
      modelContextWindowTokens: 128_000,
      name: "wake-enqueue",
      tools: { sleep: sleepTool.tool },
    });
    const actor = createFencedActorRuntime({
      agent: core.agent,
      continuations: [createBuiltinDurableDriver({ sleep: sleepTool.body }, { now: () => clock })],
      now: () => clock,
      resolveModel: core.resolveModel,
      storage,
      tools: core.tools,
    });

    const parked = await actor.deliver("sess-wake-q", { message: "Sleep" });
    expect(parked.status).toBe("parked");

    clock = 3_000;
    const waking = actor.wake("sess-wake-q");
    await wakeInFlight;

    const queued = actor.deliver("sess-wake-q", { message: "Follow-up during wake" });
    await untilQueued(actor, "sess-wake-q", 1);

    releaseWake();
    const done = await waking;
    expect(done?.status).toBe("idle");
    expect(done?.settledTurn?.output).toBe("Reply 3");
    expect((await queued).settledTurn?.output).toBe("Reply 3");
    expect(calls).toBe(3);
  });

  it("does not emit uncommitted facts via onEvent when the actor lease is lost", async () => {
    const storage = createMemoryStorage();
    const emitted: unknown[] = [];
    let entered!: () => void;
    let release!: () => void;
    const inFlight = new Promise<void>((r) => (entered = r));
    const gate = new Promise<void>((r) => (release = r));

    const { model } = createScriptedModel(async () => {
      entered();
      await gate;
      return "Uncommitted";
    });

    const core = createCoreAgent({
      instructions: "Echo.",
      model,
      modelContextWindowTokens: 128_000,
      name: "fenced-events",
    });
    const actor = createFencedActorRuntime({
      agent: core.agent,
      onEvent: (_sid, pub) => {
        emitted.push(pub);
      },
      ownerId: "owner-1",
      resolveModel: core.resolveModel,
      storage,
      tools: core.tools,
    });

    const delivering = actor.deliver("sess-lost-lease", { message: "Hello" });
    await inFlight;

    const entry = await storage.get("session:sess-lost-lease");
    const rec = JSON.parse(entry!.value);
    await storage.cas(
      "session:sess-lost-lease",
      entry!.version,
      JSON.stringify({ ...rec, fence: rec.fence + 1, ownerId: "owner-2" }),
    );

    release();
    await expect(delivering).rejects.toThrow("Lost fenced actor lease");
    expect(emitted.filter((publication) => Array.isArray(publication))).toEqual([]);
  });

  it("drains a queued approval answer arriving while the turn is running and parking", async () => {
    const baseStorage = createMemoryStorage();
    let pauseNextChunkRead = false;
    let stepEntered!: () => void;
    let releaseStep!: () => void;
    const stepStarted = new Promise<void>((r) => (stepEntered = r));
    const stepGate = new Promise<void>((r) => (releaseStep = r));
    const storage: typeof baseStorage = {
      ...baseStorage,
      async get(key) {
        if (pauseNextChunkRead && key.startsWith("chunk:")) {
          pauseNextChunkRead = false;
          stepEntered();
          await stepGate;
        }
        return await baseStorage.get(key);
      },
    };

    const ran: string[] = [];
    const { model } = createScriptedModel([
      {
        toolCalls: [
          { id: "tc-a", input: {}, name: "tool_a" },
          { id: "tc-b", input: {}, name: "tool_b" },
        ],
      },
      () => `Ran: ${ran.join(",")}`,
    ]);

    const core = createCoreAgent({
      instructions: "Run both tools.",
      model,
      modelContextWindowTokens: 128_000,
      name: "park-drain-approval",
      tools: {
        tool_a: defineTool({
          approval: () => "user-approval",
          description: "Tool A",
          execute: async () => {
            ran.push("a");
            return { ok: "a" };
          },
          inputSchema: z.object({}),
        }),
        tool_b: defineTool({
          approval: () => "user-approval",
          description: "Tool B",
          execute: async () => {
            ran.push("b");
            return { ok: "b" };
          },
          inputSchema: z.object({}),
        }),
      },
    });
    const actor = createFencedActorRuntime({
      agent: core.agent,
      capabilities: { requestInput: true },
      resolveModel: core.resolveModel,
      storage,
      tools: core.tools,
    });

    const asked = await actor.deliver("sess-park-drain", { message: "Run A and B" });
    expect(asked.status).toBe("parked");
    expect(asked.openInteractionIds).toHaveLength(2);
    const [idA, idB] = asked.openInteractionIds;

    pauseNextChunkRead = true;
    const answeringA = actor.deliver("sess-park-drain", {
      answers: [{ deliveryId: "d-a", interactionId: idA!, optionId: "approve", responseId: "r-a" }],
      deliveries: [{ deliveryId: "d-a", parts: [] }],
    });
    await stepStarted;

    const answeringB = actor.deliver("sess-park-drain", {
      answers: [{ deliveryId: "d-b", interactionId: idB!, optionId: "approve", responseId: "r-b" }],
      deliveries: [{ deliveryId: "d-b", parts: [] }],
    });
    await untilQueued(actor, "sess-park-drain", 1);

    releaseStep();
    const [finishedA, finishedB] = await Promise.all([answeringA, answeringB]);
    expect(finishedA.settledTurn?.output).toBe("Ran: a,b");
    expect(finishedB.status).toBe("idle");
    expect(finishedB.settledTurn?.output).toBe("Ran: a,b");
    expect(ran).toEqual(["a", "b"]);
  });

  it("renews the lease while a slow tool outlives leaseMs so a second owner's message queues and steers the open turn", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "Date"] });
    try {
      const storage = createMemoryStorage();
      let toolEntered!: () => void;
      let releaseTool!: () => void;
      const entered = new Promise<void>((r) => (toolEntered = r));
      const gate = new Promise<void>((r) => (releaseTool = r));
      const { model } = createScriptedModel([
        { toolCall: { id: "slow-1", input: {}, name: "slow_export" } },
        "Export finished.",
        "Follow-up handled.",
      ]);
      const core = createCoreAgent({
        instructions: "Export reports.",
        model,
        modelContextWindowTokens: 128_000,
        name: "slow-exporter",
        tools: {
          slow_export: defineTool({
            description: "Export a large report.",
            execute: async () => {
              toolEntered();
              await gate;
              return { exported: true };
            },
            inputSchema: z.object({}),
          }),
        },
      });
      const actorFor = (ownerId: string) =>
        createFencedActorRuntime({
          agent: core.agent,
          leaseMs: 300,
          ownerId,
          resolveModel: core.resolveModel,
          storage,
          tools: core.tools,
        });
      const alice = actorFor("owner-alice");
      const bob = actorFor("owner-bob");

      const running = alice.deliver("sess-heartbeat", { message: "Export the report" });
      await entered;
      await vi.advanceTimersByTimeAsync(1_000);

      const queued = await bob.deliver("sess-heartbeat", { message: "Then summarize it" });
      expect(queued.queuedOnly).toBe(true);
      expect((await bob.getRecord("sess-heartbeat"))?.ownerId).toBe("owner-alice");

      releaseTool();
      const done = await running;
      expect(done.settledTurn?.output).toBe("Export finished.");
      const record = await untilReleased(bob, "sess-heartbeat");
      expect(record?.pendingInputs).toEqual([]);
      const history = JSON.stringify(await loadHistoryChunks(storage, record!.historyChunkIds));
      expect(history).toContain("Then summarize it");
      expect(history).not.toContain("Follow-up handled.");
    } finally {
      vi.useRealTimers();
    }
  });

  it("persists cancel from a restarted runtime that shares the lease holder's ownerId", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "Date"] });
    try {
      const storage = createMemoryStorage();
      let toolEntered!: () => void;
      let releaseTool!: () => void;
      const entered = new Promise<void>((r) => (toolEntered = r));
      const gate = new Promise<void>((r) => (releaseTool = r));
      const core = createCoreAgent({
        instructions: "Export reports.",
        model: createScriptedModel([
          { toolCall: { id: "slow-1", input: {}, name: "slow_export" } },
          "Export finished.",
        ]).model,
        modelContextWindowTokens: 128_000,
        name: "restarted-exporter",
        tools: {
          slow_export: defineTool({
            description: "Export a large report.",
            execute: async () => {
              toolEntered();
              await gate;
              return { exported: true };
            },
            inputSchema: z.object({}),
          }),
        },
      });
      const actor = () =>
        createFencedActorRuntime({
          agent: core.agent,
          leaseMs: 300,
          ownerId: "stable-owner",
          resolveModel: core.resolveModel,
          storage,
          tools: core.tools,
        });
      const original = actor();
      const restarted = actor();

      const running = original.deliver("sess-restart", { message: "Export the report" });
      await entered;
      expect((await restarted.cancel("sess-restart"))?.status).toBe("running");
      expect((await restarted.getRecord("sess-restart"))?.cancelRequested).toBe(true);

      await vi.advanceTimersByTimeAsync(1_000);
      releaseTool();
      const done = await running;
      expect(done.cancelled).toBe(true);
      expect(done.settledTurn).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps an admitted input queued and releases the lease when its commit fails to write", async () => {
    const base = createMemoryStorage();
    let failChunkWrite = true;
    const storage: SessionStorage = {
      ...base,
      async cas(key, version, value) {
        if (failChunkWrite && key.startsWith("chunk:")) {
          failChunkWrite = false;
          throw new Error("disk unavailable");
        }
        return await base.cas(key, version, value);
      },
    };
    const core = createCoreAgent({
      instructions: "Echo.",
      model: createScriptedModel((_opts, n) => `Reply ${n}`).model,
      modelContextWindowTokens: 128_000,
      name: "throw-recover",
    });
    const actor = createFencedActorRuntime({
      agent: core.agent,
      ownerId: "owner-alice",
      resolveModel: core.resolveModel,
      storage,
      tools: core.tools,
    });

    await expect(actor.deliver("sess-throw", { message: "First" })).rejects.toThrow(
      "disk unavailable",
    );
    const released = await actor.getRecord("sess-throw");
    expect(released?.ownerId).toBeUndefined();
    expect(released?.leaseExpiresAt).toBeUndefined();
    expect(released?.pendingInputs.map((input) => input.message)).toEqual(["First"]);
    expect(await actor.scanDueAlarms()).toEqual(["sess-throw"]);
    expect(await storage.list("chunk:")).toEqual([]);

    const second = await actor.deliver("sess-throw", { message: "Second" });
    expect(second.queuedOnly).toBe(false);
    expect(second.status).toBe("idle");
    expect(second.settledTurn?.output).toBe("Reply 3");
    const history = await loadHistoryChunks(
      storage,
      (await actor.getRecord("sess-throw"))!.historyChunkIds,
    );
    expect(history.filter((message) => message.role === "user").map((m) => m.content)).toEqual([
      "First",
      "Second",
    ]);
  });

  it("drops an input whose own step fails, so a poisoned message cannot block the session", async () => {
    const core = createCoreAgent({
      instructions: "Write to the session stream.",
      model: createScriptedModel((_opts, n) =>
        n === 1 ? { toolCall: { id: "w-1", input: {}, name: "write" } } : `Reply ${n}`,
      ).model,
      modelContextWindowTokens: 128_000,
      name: "poison",
      tools: {
        write: defineTool({
          description: "Write.",
          execute: async (): Promise<{ readonly written: true }> => {
            throw new SessionStreamWriteError(new Error("stream closed"));
          },
          inputSchema: z.object({}),
        }),
      },
    });
    const actor = createFencedActorRuntime({
      agent: core.agent,
      resolveModel: core.resolveModel,
      storage: createMemoryStorage(),
      tools: core.tools,
    });

    await expect(actor.deliver("sess-poison", { message: "First" })).rejects.toThrow();
    expect((await actor.getRecord("sess-poison"))?.pendingInputs).toEqual([]);
    const second = await actor.deliver("sess-poison", { message: "Second" });
    expect(second.settledTurn?.output).toBe("Reply 2");
  });

  it("alarms at the earliest of several concurrent durable sleeps", async () => {
    let clock = 1;
    const sleepTool = createDurableSleepTool();
    const core = createCoreAgent({
      instructions: "Nap twice.",
      model: createScriptedModel([
        {
          toolCalls: [
            { id: "nap-short", input: { ms: 500 }, name: "sleep" },
            { id: "nap-long", input: { ms: 1_000 }, name: "sleep" },
          ],
        },
        "Both naps finished.",
      ]).model,
      modelContextWindowTokens: 128_000,
      name: "double-nap",
      tools: { sleep: sleepTool.tool },
    });
    const actor = createFencedActorRuntime({
      agent: core.agent,
      continuations: [createBuiltinDurableDriver({ sleep: sleepTool.body }, { now: () => clock })],
      now: () => clock,
      resolveModel: core.resolveModel,
      storage: createMemoryStorage(),
      tools: core.tools,
    });

    const parked = await actor.deliver("sess-naps", { message: "Take two naps" });
    expect(parked.status).toBe("parked");
    expect(parked.wakeAt).toBe(501);
    expect(await actor.scanDueAlarms(500)).toEqual([]);
    expect(await actor.scanDueAlarms(501)).toEqual(["sess-naps"]);

    clock = 501;
    const halfway = await actor.wake("sess-naps");
    expect(halfway?.status).toBe("parked");
    expect(halfway?.wakeAt).toBe(1_001);

    clock = 1_001;
    const done = await actor.wake("sess-naps");
    expect(done?.status).toBe("idle");
    expect(done?.settledTurn?.output).toBe("Both naps finished.");
  });

  it("fails a turn that runs maxStepsPerTurn steps without settling", async () => {
    let ticks = 0;
    const core = createCoreAgent({
      instructions: "Tick five times.",
      model: createScriptedModel((_opts, n) =>
        n <= 5 ? { toolCall: { id: `tick-${n}`, input: {}, name: "tick" } } : "Ticked five times.",
      ).model,
      modelContextWindowTokens: 128_000,
      name: "ticker",
      tools: {
        tick: defineTool({
          description: "Tick once.",
          execute: async () => ({ ticks: ++ticks }),
          inputSchema: z.object({}),
        }),
      },
    });
    const actor = createFencedActorRuntime({
      agent: core.agent,
      maxStepsPerTurn: 3,
      resolveModel: core.resolveModel,
      storage: createMemoryStorage(),
      tools: core.tools,
    });

    const first = await actor.deliver("sess-ticks", { message: "Start ticking" });
    expect(first.status).toBe("idle");
    expect(first.settledTurn).toEqual({
      isError: true,
      output: "The turn ran 3 steps without settling.",
    });
    expect(ticks).toBe(3);
    const record = await actor.getRecord("sess-ticks");
    expect(record?.hasRunnableWork).toBeUndefined();
    expect(record?.turnSteps).toBeUndefined();
    expect(await actor.scanDueAlarms()).toEqual([]);
  });

  it("keeps one retired generation of history chunks and deletes the older ones", async () => {
    const storage = createMemoryStorage();
    const core = createCoreAgent({
      instructions: "Echo.",
      model: createScriptedModel((_opts, n) => `Reply ${n}`).model,
      modelContextWindowTokens: 128_000,
      name: "chunk-gc",
    });
    const actor = createFencedActorRuntime({
      agent: core.agent,
      resolveModel: core.resolveModel,
      storage,
      tools: core.tools,
    });

    for (let turn = 1; turn <= 20; turn += 1) {
      await actor.deliver("sess-chunks", { message: `Message ${turn}` });
    }
    const record = await actor.getRecord("sess-chunks");
    expect(record?.historyChunkIds.length).toBeGreaterThan(1);
    expect(record?.retiredChunkIds?.length).toBeGreaterThan(0);
    expect((await storage.list("chunk:")).toSorted()).toEqual(
      [...new Set([...record!.historyChunkIds, ...(record!.retiredChunkIds ?? [])])]
        .map((id) => `chunk:${id}`)
        .toSorted(),
    );
  });

  it("answers a second send() with its own turn while the first owner still awaits a slow observer", async () => {
    let observing!: () => void;
    let releaseObserver!: () => void;
    let releaseModel!: () => void;
    const observerBlocked = new Promise<void>((r) => (observing = r));
    const observerGate = new Promise<void>((r) => (releaseObserver = r));
    const modelGate = new Promise<void>((r) => (releaseModel = r));
    let blocked = false;
    const { model } = createScriptedModel(async (_options, n) => {
      if (n === 2) await modelGate;
      return `Reply ${n}`;
    });
    const core = createCoreAgent({
      model,
      modelContextWindowTokens: 128_000,
      name: "slow-observer",
    });
    const actor = createFencedActorRuntime({
      agent: core.agent,
      onEvent: async (_sid, publication) => {
        if (blocked || !Array.isArray(publication)) return;
        if (!publication.some((fact) => fact.type === "turn.settled")) return;
        blocked = true;
        observing();
        await observerGate;
      },
      resolveModel: core.resolveModel,
      storage: createMemoryStorage(),
      tools: core.tools,
    });

    const first = actor.deliver("sess-observer", { message: "Alice asks first" });
    await observerBlocked;
    const second = actor.deliver("sess-observer", { message: "Bob asks next" });
    await untilQueued(actor, "sess-observer", 0);
    await new Promise((resolve) => setTimeout(resolve, 5));
    releaseObserver();
    await new Promise((resolve) => setTimeout(resolve, 5));
    releaseModel();

    expect((await first).settledTurn?.output).toBe("Reply 1");
    expect((await second).settledTurn?.output).toBe("Reply 2");
  });

  it("keeps the original caller's reply when the same delivery is retried while it runs", async () => {
    let entered!: () => void;
    let release!: () => void;
    const running = new Promise<void>((r) => (entered = r));
    const gate = new Promise<void>((r) => (release = r));
    const { model } = createScriptedModel(async () => {
      entered();
      await gate;
      return "Invoice sent.";
    });
    const core = createCoreAgent({ model, modelContextWindowTokens: 128_000, name: "retry" });
    const actor = createFencedActorRuntime({
      agent: core.agent,
      resolveModel: core.resolveModel,
      storage: createMemoryStorage(),
      tools: core.tools,
    });
    const input = { deliveries: [{ deliveryId: "d-alice", parts: [] }], message: "Send it" };

    const original = actor.deliver("sess-retry", input);
    await running;
    const retried = await actor.deliver("sess-retry", input);
    release();

    expect(retried.duplicate).toBe(true);
    const answered = await Promise.race([
      original,
      new Promise<undefined>((resolve) => setTimeout(() => resolve(undefined), 1_000)),
    ]);
    expect(answered?.settledTurn?.output).toBe("Invoice sent.");
  });

  it.each(["cancel", "steer"] as const)(
    "applies a remote %s during the owner's heartbeat",
    async (action) => {
      vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
      const entered = Promise.withResolvers<AbortSignal | undefined>();
      const release = Promise.withResolvers<void>();
      const storage = createMemoryStorage();
      let calls = 0;
      const core = createCoreAgent({
        model: createScriptedModel(async ({ abortSignal }) => {
          calls += 1;
          if (calls === 1) {
            abortSignal?.addEventListener("abort", () => release.resolve(), { once: true });
            entered.resolve(abortSignal);
            await release.promise;
          }
          return `Reply ${calls}.`;
        }).model,
        modelContextWindowTokens: 128_000,
        name: "remote-control",
      });
      const actorFor = (ownerId: string) =>
        createFencedActorRuntime({
          agent: core.agent,
          leaseMs: 300,
          now: () => 1_000,
          ownerId,
          resolveModel: core.resolveModel,
          storage,
          tools: core.tools,
        });
      const owner = actorFor("owner-A");
      const remote = actorFor("owner-B");
      const sessionId = "sess-remote";
      const first = owner.deliver(sessionId, { message: "Hello" });
      try {
        const signal = await entered.promise;
        if (action === "cancel") await remote.cancel(sessionId);
        else {
          const queued = await remote.deliver(sessionId, { message: "Updated request" });
          expect(queued.queuedOnly).toBe(true);
        }
        expect(signal?.aborted).toBe(false);
        await vi.advanceTimersByTimeAsync(100);
        expect(signal?.aborted).toBe(true);

        const result = await first;
        if (action === "cancel") {
          expect(result).toMatchObject({ cancelled: true, exit: { kind: "settled" } });
          expect((await owner.getRecord(sessionId))?.cancelRequested).toBeUndefined();
          await expect(remote.deliver(sessionId, { message: "Next turn" })).resolves.toMatchObject({
            settledTurn: { output: "Reply 2." },
          });
        } else {
          expect(result.settledTurn?.output).toBe("Reply 2.");
        }
      } finally {
        release.resolve();
        await first.catch(() => undefined);
        vi.useRealTimers();
      }
    },
  );

  it("deletes the history chunks a commit wrote before a later chunk write failed", async () => {
    const base = createMemoryStorage();
    let armed = false;
    const storage: SessionStorage = {
      ...base,
      async cas(key, version, value) {
        if (armed && key.startsWith("chunk:") && JSON.parse(value).length === 1) {
          throw new Error("disk unavailable");
        }
        return await base.cas(key, version, value);
      },
    };
    const core = createCoreAgent({
      model: createScriptedModel((_options, n) =>
        n === 8 ? { toolCall: { id: "look-1", input: {}, name: "look" } } : `Reply ${n}`,
      ).model,
      modelContextWindowTokens: 128_000,
      name: "staged-chunks",
      tools: {
        look: defineTool({
          description: "Look.",
          execute: async () => ({ seen: true }),
          inputSchema: z.object({}),
        }),
      },
    });
    const actor = createFencedActorRuntime({
      agent: core.agent,
      resolveModel: core.resolveModel,
      storage,
      tools: core.tools,
    });
    for (let turn = 1; turn <= 7; turn += 1) {
      await actor.deliver("sess-staged", { message: `Message ${turn}` });
    }

    armed = true;
    await expect(actor.deliver("sess-staged", { message: "Look around" })).rejects.toThrow(
      "disk unavailable",
    );

    const record = await actor.getRecord("sess-staged");
    expect((await storage.list("chunk:")).toSorted()).toEqual(
      [...new Set([...record!.historyChunkIds, ...(record!.retiredChunkIds ?? [])])]
        .map((id) => `chunk:${id}`)
        .toSorted(),
    );
  });

  it.each(["retry", "wake"] as const)(
    "acknowledges queued deliveries after a failed slice and drains them on %s",
    async (resume) => {
      let entered!: () => void;
      let release!: () => void;
      const writing = new Promise<void>((r) => (entered = r));
      const gate = new Promise<void>((r) => (release = r));
      const core = createCoreAgent({
        model: createScriptedModel((_opts, n) =>
          n === 1 ? { toolCall: { id: "w-1", input: {}, name: "write" } } : `Reply ${n}`,
        ).model,
        modelContextWindowTokens: 128_000,
        name: "queued-behind-failure",
        tools: {
          write: defineTool({
            description: "Write.",
            execute: async (): Promise<{ readonly written: true }> => {
              entered();
              await gate;
              throw new SessionStreamWriteError(new Error("stream closed"));
            },
            inputSchema: z.object({}),
          }),
        },
      });
      const config = {
        agent: core.agent,
        resolveModel: core.resolveModel,
        storage: createMemoryStorage(),
        tools: core.tools,
      };
      const actor = createFencedActorRuntime(config);
      const successor = createFencedActorRuntime(config);
      const bob = { deliveries: [{ deliveryId: "d-bob", parts: [] }], message: "Bob asks" };
      const carol = { deliveries: [{ deliveryId: "d-carol", parts: [] }], message: "Carol asks" };

      const alice = actor.deliver("sess-queued", { message: "Alice asks" });
      await writing;
      const bobFirst = actor.deliver("sess-queued", bob);
      const carolFirst = actor.deliver("sess-queued", carol);
      await untilQueued(actor, "sess-queued", 2);
      release();

      await expect(alice).rejects.toThrow();
      const released = await untilReleased(actor, "sess-queued");
      expect(released?.pendingInputs.map((input) => input.message)).toEqual([
        "Bob asks",
        "Carol asks",
      ]);

      const drained =
        resume === "retry"
          ? await actor.deliver("sess-queued", bob)
          : await successor.wake("sess-queued");
      expect(drained?.duplicate).toBeUndefined();
      expect(drained?.settledTurn?.output).toMatch(/^Reply \d$/);
      const acknowledgements = await Promise.race([
        Promise.all([bobFirst, carolFirst]),
        new Promise((resolve) => setImmediate(() => resolve("still pending after drain"))),
      ]);
      expect(acknowledgements).toEqual([
        expect.objectContaining({ deliveryId: "d-bob", queuedOnly: true }),
        expect.objectContaining({ deliveryId: "d-carol", queuedOnly: true }),
      ]);
      const record = await untilReleased(successor, "sess-queued");
      expect(record?.pendingInputs).toEqual([]);
      expect(record?.deliveredIds).toEqual(expect.arrayContaining(["d-bob", "d-carol"]));
    },
  );

  it("leaves an unknown session unwritten when it is woken or cancelled", async () => {
    const storage = createMemoryStorage();
    const core = createCoreAgent({
      model: createScriptedModel(["Hi."]).model,
      modelContextWindowTokens: 128_000,
      name: "unknown-session",
    });
    const actor = createFencedActorRuntime({
      agent: core.agent,
      resolveModel: core.resolveModel,
      storage,
      tools: core.tools,
    });

    expect(await actor.wake("sess-unknown")).toBeUndefined();
    expect(await actor.cancel("sess-unknown")).toBeUndefined();
    expect(await storage.list("")).toEqual([]);
  });

  it("rejects clear, compact, and end on another named actor's idle session in shared storage", async () => {
    const storage = createMemoryStorage();
    const actorFor = (name: string) => {
      const core = createCoreAgent({
        model: createScriptedModel(["Hi.", "Again."]).model,
        modelContextWindowTokens: 128_000,
        name,
      });
      return createFencedActorRuntime({
        agent: core.agent,
        resolveModel: core.resolveModel,
        rootSessionIdOf: (sessionId) => `root:${sessionId}`,
        storage,
        tools: core.tools,
      });
    };
    const alpha = actorFor("alpha");
    const beta = actorFor("beta");

    expect((await alpha.deliver("sess-alpha", { message: "Hello" })).status).toBe("idle");
    const owned = await alpha.getRecord("sess-alpha");
    const ownership = /belongs to actor "alpha", not "beta"/;
    await expect(beta.clear("sess-alpha")).rejects.toThrow(ownership);
    await expect(beta.compact("sess-alpha")).rejects.toThrow(ownership);
    await expect(beta.end("sess-alpha", "done")).rejects.toThrow(ownership);
    expect(await alpha.getRecord("sess-alpha")).toEqual(owned);

    await beta.clear("sess-beta");
    expect(await beta.getRecord("sess-beta")).toMatchObject({
      actorName: "beta",
      rootSessionId: "root:sess-beta",
    });
    await expect(alpha.end("sess-beta", "done")).rejects.toThrow(
      /belongs to actor "beta", not "alpha"/,
    );
  });

  it("skips an unreadable session record while scanning for due alarms", async () => {
    const storage = createMemoryStorage();
    const core = createCoreAgent({
      model: createScriptedModel(["Hi."]).model,
      modelContextWindowTokens: 128_000,
      name: "scan-corrupt",
    });
    const actor = createFencedActorRuntime({
      agent: core.agent,
      resolveModel: core.resolveModel,
      storage,
      tools: core.tools,
    });
    await storage.cas("session:sess-corrupt", null, "{not json");
    await storage.cas(
      "session:sess-future",
      null,
      JSON.stringify({ schemaVersion: 999, sessionId: "sess-future" }),
    );
    await actor.deliver("sess-due", { message: "Hello" });
    const entry = await storage.get("session:sess-due");
    await storage.cas(
      "session:sess-due",
      entry!.version,
      JSON.stringify({ ...JSON.parse(entry!.value), wakeAt: 0 }),
    );

    expect(await actor.scanDueAlarms()).toEqual(["sess-due"]);
  });

  it("answers a committed turn even when loading the harness for its event handlers fails", async () => {
    const core = createCoreAgent({
      harness: defineHarness({ on: { "turn.settled": () => undefined } }),
      model: createScriptedModel(["Committed reply."]).model,
      modelContextWindowTokens: 128_000,
      name: "observer-harness-failure",
    });
    let settled = false;
    const actor = createFencedActorRuntime({
      agent: {
        ...core.agent,
        harness: async () => {
          if (settled) throw new Error("harness unavailable");
          return await core.agent.harness();
        },
      },
      onEvent: (_sid, publication) => {
        if (Array.isArray(publication) && publication.some((f) => f.type === "turn.settled"))
          settled = true;
      },
      resolveModel: core.resolveModel,
      storage: createMemoryStorage(),
      tools: core.tools,
    });

    const result = await actor.deliver("sess-observer-harness", { message: "Hello" });

    expect(settled).toBe(true);
    expect(result.settledTurn?.output).toBe("Committed reply.");
  });

  it("stops a running slice as soon as its heartbeat finds another runtime holds the lease", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    try {
      const storage = createMemoryStorage();
      const entered = Promise.withResolvers<void>();
      let toolSignal: AbortSignal | undefined;
      const core = createCoreAgent({
        model: createScriptedModel([
          { toolCall: { id: "export-1", input: {}, name: "export_report" } },
          "Exported.",
        ]).model,
        modelContextWindowTokens: 128_000,
        name: "lease-loss",
        tools: {
          export_report: defineTool({
            description: "Export a large report.",
            execute: async (_input, { abortSignal }) => {
              toolSignal = abortSignal;
              entered.resolve();
              await new Promise<never>(() => {});
            },
            inputSchema: z.object({}),
          }),
        },
      });
      const actor = createFencedActorRuntime({
        agent: core.agent,
        leaseMs: 300,
        ownerId: "owner-alice",
        resolveModel: core.resolveModel,
        storage,
        tools: core.tools,
      });

      const running = actor.deliver("sess-lease-loss", { message: "Export the report" });
      running.catch(() => undefined);
      await entered.promise;
      const entry = await storage.get("session:sess-lease-loss");
      const taken = JSON.parse(entry!.value);
      await storage.cas(
        "session:sess-lease-loss",
        entry!.version,
        JSON.stringify({ ...taken, fence: taken.fence + 1, ownerId: "owner-bob" }),
      );
      await vi.advanceTimersByTimeAsync(100);

      expect(toolSignal?.aborted).toBe(true);
      await expect(running).rejects.toThrow("Lost fenced actor lease");
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps scanning for due alarms when one session record cannot be read", async () => {
    const base = createMemoryStorage();
    const storage: SessionStorage = {
      ...base,
      async get(key) {
        if (key === "session:sess-unreachable") throw new Error("read timed out");
        return await base.get(key);
      },
    };
    const core = createCoreAgent({
      model: createScriptedModel(["Hi."]).model,
      modelContextWindowTokens: 128_000,
      name: "scan-reject",
    });
    const actor = createFencedActorRuntime({
      agent: core.agent,
      resolveModel: core.resolveModel,
      storage,
      tools: core.tools,
    });
    await base.cas("session:sess-unreachable", null, "{}");
    await actor.deliver("sess-due", { message: "Hello" });
    const entry = await base.get("session:sess-due");
    await base.cas(
      "session:sess-due",
      entry!.version,
      JSON.stringify({ ...JSON.parse(entry!.value), wakeAt: 0 }),
    );

    expect(await actor.scanDueAlarms()).toEqual(["sess-due"]);
  });

  it("keeps a successor's history when a paused writer deletes the chunks its failed commit staged", async () => {
    const storage = createMemoryStorage();
    const history = [anchorToTurn(createUserMessage("user", "Alice's first message"), "turn_1")];
    const staged: string[] = [];
    await saveHistoryChunks(storage, "sess-paused", history, [], staged);

    const successor = await saveHistoryChunks(storage, "sess-paused", history, []);
    await deleteHistoryChunks(storage, staged);

    expect(successor).not.toEqual(staged);
    expect(await loadHistoryChunks(storage, successor)).toEqual(history);
  });

  it("stores canonical EveMessage JSON in history chunks and hydrates back to HarnessModelMessage losslessly", async () => {
    const storage = createMemoryStorage();
    const history: HarnessModelMessage[] = [
      anchorToTurn(
        createUserMessage("user", [
          { text: "Analyze chart", type: "text" },
          {
            data: new Uint8Array([1, 2, 3]),
            filename: "chart.png",
            mediaType: "image/png",
            type: "file",
          },
        ]),
        "turn_1",
      ),
      {
        content: [
          {
            providerOptions: { anthropic: { signature: "sig-1" } },
            text: "Thinking.",
            type: "reasoning",
          },
          { input: { metric: "p95" }, toolCallId: "call_1", toolName: "query", type: "tool-call" },
        ],
        role: "assistant",
      },
      {
        content: [
          {
            output: { type: "error-text", value: "Timed out" },
            toolCallId: "call_1",
            toolName: "query",
            type: "tool-result",
          },
        ],
        role: "tool",
      },
    ];

    const chunkIds = await saveHistoryChunks(storage, "sess-eve-chunk", history, []);
    expect(chunkIds).toHaveLength(1);

    const rawChunk = await storage.get(`chunk:${chunkIds[0]!}`);
    const parsed = JSON.parse(rawChunk!.value) as unknown[];
    expect(parsed).toEqual([
      {
        content: [
          { text: "Analyze chart", type: "text" },
          {
            filename: "chart.png",
            mediaType: "image/png",
            source: { data: "AQID", kind: "base64" },
            type: "file",
          },
        ],
        kind: "user",
        metadata: { "eve.turn": "turn_1" },
        role: "user",
      },
      {
        content: [
          { signature: "sig-1", text: "Thinking.", type: "reasoning" },
          { callId: "call_1", input: { metric: "p95" }, toolName: "query", type: "tool-call" },
        ],
        role: "assistant",
      },
      {
        content: [
          {
            callId: "call_1",
            isError: true,
            output: "Timed out",
            toolName: "query",
            type: "tool-result",
          },
        ],
        role: "tool",
      },
    ]);

    const hydrated = await loadHistoryChunks(storage, chunkIds);
    expect(hydrated[0]).toEqual({
      content: [
        { text: "Analyze chart", type: "text" },
        { data: "AQID", filename: "chart.png", mediaType: "image/png", type: "file" },
      ],
      kind: "user",
      metadata: { "eve.turn": "turn_1" },
      role: "user",
    });
    expect(hydrated[1]).toEqual(history[1]);
    expect(hydrated[2]).toEqual(history[2]);
  });

  it("hydrates pre-upgrade AI SDK ModelMessage history chunks without corrupting tool calls or files", async () => {
    const storage = createMemoryStorage();
    const legacyChunk = [
      {
        content: [
          {
            data: "AQID",
            filename: "legacy.bin",
            mediaType: "application/octet-stream",
            type: "file",
          },
        ],
        kind: "user",
        role: "user",
      },
      {
        content: [
          { input: { id: 1 }, toolCallId: "legacy_c1", toolName: "lookup", type: "tool-call" },
        ],
        role: "assistant",
      },
      {
        content: [
          {
            providerOptions: { anthropic: { signature: "sig-legacy-1" } },
            text: "Legacy thought.",
            type: "reasoning",
          },
          {
            providerOptions: { anthropic: { signature: "sig-cmp-1", type: "compaction" } },
            text: "Legacy summary.",
            type: "text",
          },
        ],
        providerOptions: { anthropic: { cacheControl: { type: "ephemeral" } } },
        role: "assistant",
      },
      {
        content: [
          {
            output: { type: "text", value: "ok" },
            toolCallId: "legacy_c1",
            toolName: "lookup",
            type: "tool-result",
          },
        ],
        role: "tool",
      },
    ];
    await storage.cas("chunk:legacy-chunk-1", null, JSON.stringify(legacyChunk));

    expect(await loadHistoryChunks(storage, ["legacy-chunk-1"])).toEqual(legacyChunk);
  });
});
