import { MockLanguageModelV4 } from "ai/test";
import { describe, expect, it, vi } from "vitest";
import { z } from "#compiled/zod/index.js";

import { createCoreAgent } from "#embed/core-agent.js";
import type { SessionPublication } from "#harness/types.js";
import { createBuiltinDurableDriver } from "#hosts/fenced/durable-tools.js";
import type { StoredLine } from "#protocol/session-events/envelope.js";
import { createDurableSleepTool } from "#testing/workflow-fixtures/durable-sleep-tool.js";
import { always, steered } from "#tools/approval/policies.js";
import { storedProjection } from "#harness/session-machine/view.js";
import { projectActorCheckpoint } from "#hosts/fenced/actor-shared.js";
import { createFencedActorRuntime, type FencedActorRuntime } from "#hosts/fenced/fenced-actor.js";
import {
  canAdmitDuringActiveTurn,
  createInitialSessionRecord,
  deleteHistoryChunks,
  joinSessionContext,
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
    expect(record?.userState?.["actor-visits-mem"]).toBe(1);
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

  it("requires a fenced checkpoint before a superseded local slice can execute a tool", async () => {
    const storage = createMemoryStorage();
    let clock = 1_000;
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const call = { toolCall: { id: "once", name: "record", input: {} } };
    let executions = 0;
    const core = createCoreAgent({
      model: createScriptedModel([
        async () => {
          entered.resolve();
          await release.promise;
          return call;
        },
        call,
        "Done.",
      ]).model,
      modelContextWindowTokens: 128_000,
      tools: {
        record: defineTool({
          description: "Record once.",
          inputSchema: z.object({}),
          execute: () => ++executions,
        }),
      },
    });
    const actor = createFencedActorRuntime({ ...core, storage, now: () => clock });
    await storage.cas(
      "session:race",
      null,
      JSON.stringify({
        ...createInitialSessionRecord("race", clock),
        pendingInputs: [
          { deliveryId: "d", deliveries: [{ deliveryId: "d", parts: [] }], message: "Record" },
        ],
      }),
    );
    const old = actor.wake("race");
    await entered.promise;
    clock += 60_000;
    const newer = await actor.wake("race");
    release.resolve();
    await expect(old).rejects.toThrow(/Lost fenced actor lease/);
    expect(newer?.settledTurn?.output).toBe("Done.");
    expect(executions).toBe(1);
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
    await storage.cas("alarm:sess-corrupt:1", null, JSON.stringify({ wakeAt: 0 }));
    await storage.cas(
      "session:sess-future",
      null,
      JSON.stringify({ schemaVersion: 999, sessionId: "sess-future" }),
    );
    await storage.cas("alarm:sess-future:1", null, JSON.stringify({ wakeAt: 0 }));
    await actor.deliver("sess-due", { message: "Hello" });
    const entry = await storage.get("session:sess-due");
    await storage.cas(
      "session:sess-due",
      entry!.version,
      JSON.stringify({ ...JSON.parse(entry!.value), wakeAt: 0 }),
    );
    await storage.cas("alarm:sess-due:1", null, JSON.stringify({ wakeAt: 0 }));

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
    await base.cas("alarm:sess-unreachable:1", null, JSON.stringify({ wakeAt: 0 }));
    await actor.deliver("sess-due", { message: "Hello" });
    const entry = await base.get("session:sess-due");
    await base.cas(
      "session:sess-due",
      entry!.version,
      JSON.stringify({ ...JSON.parse(entry!.value), wakeAt: 0 }),
    );
    await base.cas("alarm:sess-due:1", null, JSON.stringify({ wakeAt: 0 }));

    expect(await actor.scanDueAlarms()).toEqual(["sess-due"]);
  });

  it("keeps an interrupted tool turn recoverable without refreshing the alarm between model calls", async () => {
    const base = createMemoryStorage();
    const reads: string[] = [];
    let alarmWrites = 0;
    const storage: SessionStorage = {
      ...base,
      get(key) {
        reads.push(key);
        return base.get(key);
      },
      cas(key, version, value) {
        if (key.startsWith("alarm:")) alarmWrites++;
        return base.cas(key, version, value);
      },
    };
    const resumed = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    const core = createCoreAgent({
      model: createScriptedModel([
        { toolCall: { id: "echo-1", input: {}, name: "echo" } },
        async () => {
          resumed.resolve();
          await finish.promise;
          return "Done";
        },
      ]).model,
      modelContextWindowTokens: 128_000,
      tools: {
        echo: defineTool({ description: "Echo", execute: () => "ok", inputSchema: z.object({}) }),
      },
    });
    const actor = createFencedActorRuntime({
      agent: core.agent,
      now: () => 1_000,
      resolveModel: core.resolveModel,
      storage,
      tools: core.tools,
    });
    await base.cas("alarm:__indexed__", null, "1");
    const running = actor.deliver("hop", { message: "Echo" });
    try {
      await resumed.promise;
      expect(reads.filter((key) => key.startsWith("session:") || key.startsWith("alarm:"))).toEqual(
        ["session:hop"],
      );
      expect(alarmWrites).toBe(1);
      expect(await actor.scanDueAlarms(32_000)).toEqual(["hop"]);
    } finally {
      finish.resolve();
      await running;
    }
  });

  it("scans only active alarm: keys without reading idle historical session: records", async () => {
    const base = createMemoryStorage();
    const readKeys: string[] = [];
    const listPrefixes: string[] = [];
    const storage: SessionStorage = {
      cas: (k, v, val) => base.cas(k, v, val),
      delete: (k) => base.delete(k),
      deletePrefix: (p) => base.deletePrefix?.(p) ?? Promise.resolve(),
      async get(key) {
        readKeys.push(key);
        return await base.get(key);
      },
      async list(prefix) {
        listPrefixes.push(prefix);
        return await base.list(prefix);
      },
    };
    let clock = 1_000;
    const sleepTool = createDurableSleepTool();
    const core = createCoreAgent({
      model: createScriptedModel(
        Array.from({ length: 102 }, (_, i) =>
          i === 100
            ? { toolCall: { id: "sleep-1", input: { ms: 500 }, name: "sleep" } }
            : `Idle reply ${i}`,
        ),
      ).model,
      modelContextWindowTokens: 128_000,
      name: "alarm-index-agent",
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

    await actor.scanDueAlarms(clock);
    for (let i = 0; i < 100; i += 1) {
      await actor.deliver(`idle-${i}`, { message: `Hi ${i}` });
    }
    const sleeping = await actor.deliver("due-1", { message: "Sleep briefly" });
    expect(sleeping.status).toBe("parked");

    readKeys.length = 0;
    listPrefixes.length = 0;
    clock = 2_000;
    expect(await actor.scanDueAlarms()).toEqual(["due-1"]);
    expect(listPrefixes).toEqual(["alarm:"]);
    expect(readKeys).toEqual(["alarm:__indexed__", "alarm:due-1:1", "session:due-1"]);
  });

  it("backfills pre-upgrade session: records on first scan and preserves fresh pre-acquisition intents", async () => {
    const storage = createMemoryStorage();
    let clock = 5_000;
    const core = createCoreAgent({
      model: createScriptedModel(["Done."]).model,
      modelContextWindowTokens: 128_000,
      name: "legacy-alarm-agent",
    });
    const actor = createFencedActorRuntime({
      agent: core.agent,
      now: () => clock,
      resolveModel: core.resolveModel,
      storage,
      tools: core.tools,
    });
    await actor.deliver("legacy-due", { message: "Seed" });
    const legacyEntry = await storage.get("session:legacy-due");
    await storage.cas(
      "session:legacy-due",
      legacyEntry!.version,
      JSON.stringify({ ...JSON.parse(legacyEntry!.value), wakeAt: 1_000 }),
    );
    await storage.delete("alarm:legacy-due:1");
    await storage.delete("alarm:__indexed__");
    await storage.cas("alarm:racing-new:1", null, JSON.stringify({ intentAt: clock, wakeAt: 0 }));

    expect(await actor.scanDueAlarms(clock)).toEqual(["legacy-due"]);
    expect(await storage.get("alarm:legacy-due:1")).toBeDefined();
    expect(await storage.get("alarm:racing-new:1")).toBeDefined();

    clock += 65_000;
    expect(await actor.scanDueAlarms(clock)).toEqual(["legacy-due"]);
    expect(await storage.get("alarm:racing-new:1")).toBeUndefined();
  });

  it("removes the failed steering input rather than an earlier queued input on pre-commit error", async () => {
    const storage = createMemoryStorage();
    const gate = Promise.withResolvers<void>();
    const entered = Promise.withResolvers<void>();
    const core = createCoreAgent({
      instructions: "Run tools.",
      model: createScriptedModel([
        { toolCall: { id: "t-1", input: {}, name: "wait_gate" } },
        { toolCall: { id: "t-2", input: {}, name: "poison_step" } },
        "Never reached.",
      ]).model,
      modelContextWindowTokens: 128_000,
      name: "drop-taken-agent",
      tools: {
        poison_step: defineTool({
          description: "Throws fatal stream write error.",
          execute: async (): Promise<{ readonly ok: true }> => {
            throw new SessionStreamWriteError(new Error("boom on steering slice"));
          },
          inputSchema: z.object({}),
        }),
        wait_gate: defineTool({
          description: "Wait on gate.",
          execute: async () => {
            entered.resolve();
            await gate.promise;
            return { ok: true };
          },
          inputSchema: z.object({}),
        }),
      },
    });
    const actor = createFencedActorRuntime({
      agent: core.agent,
      maxStepsPerSlice: 1,
      resolveModel: core.resolveModel,
      storage,
      tools: core.tools,
    });

    const first = actor.deliver("sess-drop", {
      deliveries: [{ deliveryId: "d-first", parts: [{ kind: "text", text: "First" }] }],
      message: "First",
    });
    await entered.promise;
    const queued = actor.deliver("sess-drop", {
      deliveries: [{ deliveryId: "d-queued", parts: [{ kind: "text", text: "Queued A" }] }],
      message: "Queued A",
      turnPolicy: "queue",
    });
    const steering = actor.deliver("sess-drop", {
      deliveries: [{ deliveryId: "d-steer", parts: [{ kind: "text", text: "Steer B" }] }],
      message: "Steer B",
    });
    gate.resolve();
    await expect(first).rejects.toThrow("boom on steering slice");
    await queued.catch(() => undefined);
    await steering.catch(() => undefined);

    const record = await actor.getRecord("sess-drop");
    expect(record?.pendingInputs.map((entry) => entry.message)).toEqual(["Queued A"]);
  });

  it("retries alarm backfill on the next scan when a transient storage read fails during migration", async () => {
    const base = createMemoryStorage();
    let failOnce = true;
    const flakyStorage: SessionStorage = {
      cas: (k, e, v) => base.cas(k, e, v),
      delete: (k) => base.delete(k),
      deletePrefix: (p) => base.deletePrefix?.(p) ?? Promise.resolve(),
      async get(key) {
        if (failOnce && key === "session:legacy-due") {
          failOnce = false;
          throw new Error("transient storage outage");
        }
        return await base.get(key);
      },
      list: (p) => base.list(p),
    };
    const legacy = {
      ...createInitialSessionRecord("legacy-due", 1_000),
      fence: 1,
      wakeAt: 1_500,
    };
    await base.cas("session:legacy-due", null, JSON.stringify(legacy));
    const core = createCoreAgent({
      instructions: "Test.",
      model: createScriptedModel(["ok"]).model,
      modelContextWindowTokens: 128_000,
    });
    const actor = createFencedActorRuntime({
      agent: core.agent,
      now: () => 2_000,
      resolveModel: core.resolveModel,
      storage: flakyStorage,
      tools: core.tools,
    });

    expect(await actor.scanDueAlarms(2_000)).toEqual([]);
    expect(await base.get("alarm:__indexed__")).toBeUndefined();
    expect(await actor.scanDueAlarms(2_000)).toEqual(["legacy-due"]);
    expect(await base.get("alarm:__indexed__")).toBeDefined();
  });

  it("hands over proactively on maxDurationMs / shutdownSignal, releases lease immediately, and fires onHandover", async () => {
    const storage = createMemoryStorage();
    let clock = 10_000;
    const handovers: { readonly sessionId: string; readonly wakeAt?: number }[] = [];
    const shutdown = new AbortController();

    const core = createCoreAgent({
      instructions: "Run two tools.",
      model: createScriptedModel([
        { toolCall: { id: "t-1", input: {}, name: "step_one" } },
        { toolCall: { id: "t-2", input: {}, name: "step_two" } },
        "All done after handover.",
      ]).model,
      modelContextWindowTokens: 128_000,
      name: "handover-agent",
      tools: {
        step_one: defineTool({
          description: "Step 1.",
          execute: async () => {
            clock += 25_000;
            return { step: 1 };
          },
          inputSchema: z.object({}),
        }),
        step_two: defineTool({
          description: "Step 2.",
          execute: async () => ({ step: 2 }),
          inputSchema: z.object({}),
        }),
      },
    });

    const worker1 = createFencedActorRuntime({
      agent: core.agent,
      handoverReserveMs: 5_000,
      maxDurationMs: 25_000,
      now: () => clock,
      onHandover: (sessionId, wakeAt) => {
        handovers.push({ sessionId, wakeAt });
      },
      ownerId: "worker-1",
      resolveModel: core.resolveModel,
      shutdownSignal: shutdown.signal,
      storage,
      tools: core.tools,
    });

    const first = await worker1.deliver("sess-ho", { message: "Run pipeline" });
    expect(first.handover).toBe(true);
    expect(handovers).toEqual([{ sessionId: "sess-ho", wakeAt: 35_000 }]);
    const midRecord = await worker1.getRecord("sess-ho");
    expect(midRecord?.ownerId).toBeUndefined();
    expect(midRecord?.hasRunnableWork).toBe(true);
    expect(await worker1.scanDueAlarms(clock)).toEqual(["sess-ho"]);

    const worker2 = createFencedActorRuntime({
      agent: core.agent,
      now: () => clock,
      ownerId: "worker-2",
      resolveModel: core.resolveModel,
      storage,
      tools: core.tools,
    });
    const resumed = await worker2.wake("sess-ho");
    expect(resumed?.settledTurn?.output).toBe("All done after handover.");
    expect(await worker2.scanDueAlarms(clock)).toEqual([]);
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

  it("enqueues pending hook continuations once without escalating auth, and holds lease on pendingSessionEnd", async () => {
    const alice = {
      attributes: {},
      authenticator: "web",
      principalId: "alice",
      principalType: "user" as const,
    };
    const core = createCoreAgent({
      model: createScriptedModel(["Turn 1 done."]).model,
      modelContextWindowTokens: 128_000,
      name: "hook-cont-unit",
    });
    const actor = createFencedActorRuntime({
      agent: core.agent,
      resolveModel: core.resolveModel,
      storage: createMemoryStorage(),
      tools: core.tools,
    });
    await actor.deliver("sess-cont", { auth: alice, message: "Hello" });
    const rec = (await actor.getRecord("sess-cont"))!;
    const settledProjection = storedProjection(rec.state);
    const turnId = settledProjection.view.session.latestTurnId!;
    const continuation = {
      delivery: {
        auth: null,
        idempotencyKey: `sess-cont:continue:${turnId}`,
        kind: "deliver" as const,
        payloads: [{ message: "Follow up as anonymous" }],
        turnPolicy: "queue" as const,
      },
      turnId,
    };
    const nextCtx = {
      auth: { current: alice, initiator: alice },
      reactions: { continuation },
    };
    const session = { ...rec, history: [] };
    const commit = {
      hasControls: false,
      historyChunkIds: rec.historyChunkIds,
      leaseMs: 30_000,
      now: rec.updatedAt,
      ownerId: "worker",
      runnable: false,
      snapshot: { session, serializedContext: joinSessionContext(nextCtx)! },
    };
    const first = projectActorCheckpoint(rec, commit);
    expect(first.ownerId).toBe("worker");
    expect(first.pendingInputs).toHaveLength(1);
    expect(first.pendingInputs[0]?.auth).toBeNull();
    expect(first.pendingInputs[0]?.message).toBe("Follow up as anonymous");
    expect(first.pendingInputs[0]?.deliveries?.[0]?.deliveryId).toBe(
      `sess-cont:continue:${turnId}`,
    );

    const duplicate = projectActorCheckpoint(
      { ...rec, deliveredIds: [continuation.delivery.idempotencyKey] },
      commit,
    );
    expect(duplicate.ownerId).toBeUndefined();
    expect(duplicate.pendingInputs).toEqual([]);

    const withEnd = projectActorCheckpoint(rec, {
      ...commit,
      snapshot: {
        session,
        serializedContext: joinSessionContext({
          ...nextCtx,
          reactions: { continuation, sessionEnd: { hook: "stopper" } },
        })!,
      },
    });
    expect(withEnd.ownerId).toBe("worker");
    expect(withEnd.pendingInputs).toEqual([]);
  });

  it("admits same-principal follow-up steering after runtime recreation while deferring different principals", async () => {
    const alice = {
      attributes: {},
      authenticator: "web",
      principalId: "alice",
      principalType: "user" as const,
    };
    const bob = {
      attributes: {},
      authenticator: "web",
      principalId: "bob",
      principalType: "user" as const,
    };
    const storage = createMemoryStorage();
    const makeCore = () =>
      createCoreAgent({
        model: createScriptedModel([
          {
            toolCall: {
              id: "gate-1",
              input: {},
              name: "gated_op",
            },
          },
          "Handled Alice's steering follow-up.",
        ]).model,
        modelContextWindowTokens: 128_000,
        name: "cold-steer",
        tools: {
          gated_op: defineTool({
            approval: () => "user-approval",
            description: "Requires approval.",
            execute: async () => "done",
            inputSchema: z.object({}),
          }),
        },
      });
    const core1 = makeCore();
    const actor1 = createFencedActorRuntime({
      agent: core1.agent,
      resolveModel: core1.resolveModel,
      storage,
      tools: core1.tools,
    });
    const parked = await actor1.deliver("sess-cold-steer", {
      auth: alice,
      message: "Start task",
    });
    expect(parked.status).toBe("parked");

    const stored = await storage.get("session:sess-cold-steer");
    const parsed = JSON.parse(stored!.value) as SessionRecord;
    await storage.cas(
      "session:sess-cold-steer",
      stored!.version,
      JSON.stringify({
        ...parsed,
        auth: { current: alice, initiator: alice },
      }),
    );

    const core2 = createCoreAgent({
      model: createScriptedModel([
        "Handled Alice's steering follow-up.",
        "Bob's deferred turn ran after Alice settled.",
      ]).model,
      modelContextWindowTokens: 128_000,
      name: "cold-steer",
      tools: {
        gated_op: defineTool({
          approval: () => "user-approval",
          description: "Requires approval.",
          execute: async () => "done",
          inputSchema: z.object({}),
        }),
      },
    });
    const actor2 = createFencedActorRuntime({
      agent: core2.agent,
      resolveModel: core2.resolveModel,
      storage,
      tools: core2.tools,
    });
    const bobQueued = await actor2.deliver("sess-cold-steer", {
      auth: bob,
      message: "Bob tries to steer",
    });
    expect(bobQueued.status).toBe("parked");
    expect(bobQueued.queuedOnly).toBe(true);

    const recBefore = (await actor2.getRecord("sess-cold-steer"))!;
    expect(recBefore.pendingInputs).toHaveLength(1);
    expect(
      canAdmitDuringActiveTurn(
        recBefore.state,
        { auth: alice, message: "Alice steers after restart" },
        undefined,
        recBefore.auth,
      ),
    ).toBe(true);
    expect(
      canAdmitDuringActiveTurn(
        recBefore.state,
        { auth: bob, message: "Bob steers after restart" },
        undefined,
        recBefore.auth,
      ),
    ).toBe(false);

    const aliceSteered = await actor2.deliver("sess-cold-steer", {
      auth: alice,
      message: "Alice steers after restart",
    });
    expect(aliceSteered.queuedOnly).toBe(false);
    expect(aliceSteered.settledTurn?.output).toBe("Handled Alice's steering follow-up.");
  });

  it("preserves a competing acquisition's future-fence alarm intent during queued cleanup", async () => {
    const base = createMemoryStorage();
    let clock = 10_000;
    let releaseSecondSessionCas!: () => void;
    const secondCasGate = new Promise<void>((resolve) => {
      releaseSecondSessionCas = resolve;
    });
    let blockedSecond = false;
    let enteredSecond!: () => void;
    const sawSecond = new Promise<void>((resolve) => {
      enteredSecond = resolve;
    });
    const intercepted: SessionStorage = {
      async cas(key, expectedVersion, value) {
        if (key === "session:sess-race-alarm" && expectedVersion !== null) {
          const parsed = JSON.parse(value) as SessionRecord;
          if (!blockedSecond && parsed.pendingInputs.length > 0 && parsed.fence === 1) {
            blockedSecond = true;
            const res = await base.cas(key, expectedVersion, value);
            enteredSecond();
            await secondCasGate;
            return res;
          }
        }
        return await base.cas(key, expectedVersion, value);
      },
      delete: (key) => base.delete(key),
      get: (key) => base.get(key),
      list: (prefix) => base.list(prefix),
    };

    const seed = createInitialSessionRecord("sess-race-alarm", clock);
    await base.cas(
      "session:sess-race-alarm",
      null,
      JSON.stringify({
        ...seed,
        fence: 1,
        leaseExpiresAt: clock + 30_000,
        ownerId: "owner-old",
      }),
    );

    const core = createCoreAgent({
      model: createScriptedModel(["Done."]).model,
      modelContextWindowTokens: 128_000,
      name: "alarm-race",
    });
    const actorA = createFencedActorRuntime({
      agent: core.agent,
      now: () => clock,
      ownerId: "worker-a",
      resolveModel: core.resolveModel,
      storage: intercepted,
      tools: core.tools,
    });

    const deliverA = actorA.deliver("sess-race-alarm", { message: "Queued by A" });
    await sawSecond;
    await base.cas(
      "alarm:sess-race-alarm:2",
      (await base.get("alarm:sess-race-alarm:2"))?.version ?? null,
      JSON.stringify({ intentAt: clock + 31_000, wakeAt: clock + 61_000 }),
    );
    releaseSecondSessionCas();
    const resA = await deliverA;
    expect(resA.queuedOnly).toBe(true);
    expect(await base.get("alarm:sess-race-alarm:2")).toBeDefined();
  });

  it("writes an alarm for the actual acquired fence before removing a stale intent when fence advances mid-acquire", async () => {
    const base = createMemoryStorage();
    let clock = 20_000;
    let firstIntentSeen = false;
    let releaseFirstCas!: () => void;
    const firstCasGate = new Promise<void>((resolve) => {
      releaseFirstCas = resolve;
    });
    let intentWritten!: () => void;
    const sawIntent = new Promise<void>((resolve) => {
      intentWritten = resolve;
    });
    const alarmsAtSliceStart: (string | undefined)[] = [];
    const intercepted: SessionStorage = {
      async cas(key, expectedVersion, value) {
        if (key === "alarm:sess-stale-intent:1" && expectedVersion === null && !firstIntentSeen) {
          firstIntentSeen = true;
          const res = await base.cas(key, expectedVersion, value);
          intentWritten();
          await firstCasGate;
          return res;
        }
        return await base.cas(key, expectedVersion, value);
      },
      delete: (key) => base.delete(key),
      get: (key) => base.get(key),
      list: (prefix) => base.list(prefix),
    };

    const core = createCoreAgent({
      model: createScriptedModel(["Done after stale intent."]).model,
      modelContextWindowTokens: 128_000,
      name: "stale-intent-race",
      tools: {
        check_alarm: defineTool({
          description: "Checks alarm key presence during slice.",
          execute: async () => {
            alarmsAtSliceStart.push((await base.get("alarm:sess-stale-intent:2"))?.value);
            return "ok";
          },
          inputSchema: z.object({}),
        }),
      },
    });
    const actor = createFencedActorRuntime({
      agent: core.agent,
      now: () => clock,
      ownerId: "worker-a",
      resolveModel: core.resolveModel,
      storage: intercepted,
      tools: core.tools,
    });

    const deliverA = actor.deliver("sess-stale-intent", { message: "Run A" });
    await sawIntent;
    const bRec = createInitialSessionRecord("sess-stale-intent", clock);
    await base.cas(
      "session:sess-stale-intent",
      null,
      JSON.stringify({ ...bRec, fence: 1, updatedAt: clock }),
    );
    await base.delete("alarm:sess-stale-intent:1");
    releaseFirstCas();

    const res = await deliverA;
    expect(res.fence).toBe(2);
    expect(res.settledTurn?.output).toBe("Done after stale intent.");
    expect(await base.get("alarm:sess-stale-intent:1")).toBeUndefined();
    expect(await base.get("alarm:sess-stale-intent:2")).toBeUndefined();
  });

  it("steals dead-owner leases immediately in scanDueAlarms() and acquire() while respecting live owners", async () => {
    const storage = createMemoryStorage();
    const clock = 10_000;
    const aliveOwners = new Set<string>(["tab:old"]);

    const initial = createInitialSessionRecord("sess-liveness", clock);
    await storage.cas(
      "session:sess-liveness",
      null,
      JSON.stringify({
        ...initial,
        fence: 1,
        hasRunnableWork: true,
        leaseExpiresAt: clock + 60_000,
        ownerId: "tab:old",
        pendingInputs: [{ deliveries: [{ deliveryId: "d-old", parts: [] }], message: "Resume me" }],
      }),
    );
    await storage.cas(
      "alarm:sess-liveness:1",
      null,
      JSON.stringify({ ownerId: "tab:old", wakeAt: clock + 60_000 }),
    );
    await storage.cas("alarm:__indexed__", null, "1");

    const core = createCoreAgent({
      model: createScriptedModel(["Recovered after tab reload."]).model,
      modelContextWindowTokens: 128_000,
      name: "liveness-test",
    });
    const actor = createFencedActorRuntime({
      agent: core.agent,
      isOwnerAlive: (id) => aliveOwners.has(id),
      leaseMs: 60_000,
      now: () => clock,
      ownerId: "tab:new",
      resolveModel: core.resolveModel,
      storage,
      tools: core.tools,
    });

    expect(await actor.scanDueAlarms(clock)).toEqual([]);
    expect(await actor.wake("sess-liveness")).toBeUndefined();

    aliveOwners.delete("tab:old");

    expect(await actor.scanDueAlarms(clock)).toEqual(["sess-liveness"]);
    const recovered = await actor.wake("sess-liveness");
    expect(recovered).toBeDefined();
    expect(recovered?.fence).toBe(2);
    expect(recovered?.settledTurn?.output).toBe("Recovered after tab reload.");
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

  it("ignores stale and null targets but honors a matching cancellation from another worker", async () => {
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
      name: "target-cancel",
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
    const sessionId = "sess-target-cancel";
    const first = owner.deliver(sessionId, { message: "Hello" });
    try {
      const signal = await entered.promise;
      await owner.cancel(sessionId, { turnId: "never-existed" });
      await owner.cancel(sessionId, { turnId: null });
      await remote.cancel(sessionId, { turnId: "never-existed" });
      await remote.cancel(sessionId, { turnId: null });
      await vi.advanceTimersByTimeAsync(100);
      expect(signal?.aborted).toBe(false);

      await remote.cancel(sessionId, { turnId: "turn_0" });
      await vi.advanceTimersByTimeAsync(100);
      expect(signal?.aborted).toBe(true);

      const result = await first;
      expect(result).toMatchObject({ cancelled: true, exit: { kind: "settled" } });
      expect((await owner.getRecord(sessionId))?.cancelRequested).toBeUndefined();
    } finally {
      release.resolve();
      await first.catch(() => undefined);
      vi.useRealTimers();
    }
  });

  it("preserves inherited steeredBy across between-turn child follow-ups so steered() still gates tools", async () => {
    const alice = {
      attributes: {},
      authenticator: "test",
      principalId: "alice",
      principalType: "user",
    };
    const bob = {
      attributes: {},
      authenticator: "test",
      principalId: "bob",
      principalType: "user",
    };
    let toolRuns = 0;
    const core = createCoreAgent({
      model: createScriptedModel([
        "First child turn done.",
        { toolCall: { id: "c-steer-1", input: {}, name: "guarded" } },
        "Approved after follow-up.",
      ]).model,
      modelContextWindowTokens: 128_000,
      name: "steered-child",
      tools: {
        guarded: defineTool({
          approval: steered(),
          description: "Requires approval when steered.",
          execute: async () => {
            toolRuns += 1;
            return "ran";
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
    const first = await actor.deliver("sess-child-steered", {
      auth: alice,
      message: "Initial child task",
    });
    expect(first.settledTurn?.output).toBe("First child turn done.");

    const second = await actor.deliver("sess-child-steered", {
      auth: alice,
      message: "Follow-up induced by Bob",
      steeredBy: [bob],
    });
    expect(second.status).toBe("parked");
    expect(second.openInteractionIds).toHaveLength(1);
    expect(toolRuns).toBe(0);

    const approved = await actor.deliver("sess-child-steered", {
      answers: [
        {
          deliveryId: "d-steer-approve",
          interactionId: second.openInteractionIds[0]!,
          optionId: "approve",
          responseId: "r-steer-approve",
        },
      ],
      auth: alice,
      deliveries: [{ deliveryId: "d-steer-approve", parts: [] }],
    });
    expect(approved.settledTurn?.output).toBe("Approved after follow-up.");
    expect(toolRuns).toBe(1);
  });

  it("disables typed-answer approval conversion for delegated sessions while allowing explicit answers", async () => {
    const alice = {
      attributes: {},
      authenticator: "test",
      principalId: "alice",
      principalType: "user",
    };
    let toolRuns = 0;
    const core = createCoreAgent({
      model: createScriptedModel([
        { toolCall: { id: "c-del-1", input: {}, name: "sensitive" } },
        "Parent text did not approve.",
        "Explicit answer approved.",
      ]).model,
      modelContextWindowTokens: 128_000,
      name: "delegated-child",
      tools: {
        sensitive: defineTool({
          approval: always(),
          description: "Always requires human approval.",
          execute: async () => {
            toolRuns += 1;
            return "executed";
          },
          inputSchema: z.object({}),
        }),
      },
    });
    const storage = createMemoryStorage();
    await storage.cas(
      "session:sess-delegated-hitl",
      null,
      JSON.stringify({
        ...createInitialSessionRecord("sess-delegated-hitl", 1_000),
        context: { "eve.channel": { kind: "subagent" } },
      }),
    );
    const actor = createFencedActorRuntime({
      agent: core.agent,
      resolveModel: core.resolveModel,
      storage,
      tools: core.tools,
    });

    const parked = await actor.deliver("sess-delegated-hitl", {
      auth: alice,
      message: "Run sensitive tool",
    });
    expect(parked.status).toBe("parked");
    expect(parked.openInteractionIds).toHaveLength(1);
    expect(toolRuns).toBe(0);

    const parentFollowUp = await actor.deliver("sess-delegated-hitl", {
      auth: alice,
      message: "yes",
    });
    expect(toolRuns).toBe(0);
    expect(parentFollowUp.settledTurn?.output).toBe("Parent text did not approve.");

    const parkedAgain = await actor.deliver("sess-delegated-hitl", {
      auth: alice,
      message: "Try again",
    });
    expect(toolRuns).toBe(0);
    if (parkedAgain.openInteractionIds.length > 0) {
      const explicitApproval = await actor.deliver("sess-delegated-hitl", {
        answers: [
          {
            deliveryId: "d-del-approve",
            interactionId: parkedAgain.openInteractionIds[0]!,
            optionId: "approve",
            responseId: "r-del-approve",
          },
        ],
        auth: alice,
      });
      expect(toolRuns).toBe(1);
      expect(explicitApproval.openInteractionIds).toHaveLength(0);
    }
  });

  it("omits runtime identity when not provided instead of persisting an empty eveVersion", async () => {
    const observed: SessionPublication[] = [];
    const core = createCoreAgent({
      model: createScriptedModel(["Hello.", "Hello again."]).model,
      modelContextWindowTokens: 128_000,
      name: "no-empty-version",
    });
    const actorWithoutIdentity = createFencedActorRuntime({
      agent: core.agent,
      onEvent: (_sid, pub) => {
        observed.push(pub);
      },
      resolveModel: core.resolveModel,
      storage: createMemoryStorage(),
      tools: core.tools,
    });
    await actorWithoutIdentity.deliver("sess-no-id", { message: "hi" });
    const startedWithout = observed
      .flatMap((pub) => (Array.isArray(pub) ? pub : []))
      .find((fact) => fact.type === "session.started");
    expect(startedWithout).toBeDefined();
    expect(
      startedWithout?.type === "session.started" ? startedWithout.data.runtime : undefined,
    ).toBeUndefined();

    const observedWith: SessionPublication[] = [];
    const actorWithIdentity = createFencedActorRuntime({
      agent: core.agent,
      onEvent: (_sid, pub) => {
        observedWith.push(pub);
      },
      resolveModel: core.resolveModel,
      runtimeIdentity: { agentId: core.agent.id, agentName: core.agent.name, eveVersion: "1.2.3" },
      storage: createMemoryStorage(),
      tools: core.tools,
    });
    await actorWithIdentity.deliver("sess-with-id", { message: "hi" });
    const startedWith = observedWith
      .flatMap((pub) => (Array.isArray(pub) ? pub : []))
      .find((fact) => fact.type === "session.started");
    expect(
      startedWith?.type === "session.started" ? startedWith.data.runtime?.eveVersion : undefined,
    ).toBe("1.2.3");
  });

  it("waits to compact instead of cancelling when compact is called with a delivery object", async () => {
    const entered = Promise.withResolvers<AbortSignal | undefined>();
    const release = Promise.withResolvers<void>();
    let calls = 0;
    const core = createCoreAgent({
      model: createScriptedModel(async ({ abortSignal }) => {
        calls += 1;
        if (calls === 1) {
          entered.resolve(abortSignal);
          await release.promise;
          return "Finished turn cleanly.";
        }
        return "Compacted summary.";
      }).model,
      modelContextWindowTokens: 128_000,
      name: "compact-object-control",
    });
    const actor = createFencedActorRuntime({
      agent: core.agent,
      resolveModel: core.resolveModel,
      storage: createMemoryStorage(),
      tools: core.tools,
    });
    const running = actor.deliver("sess-compact-obj", { message: "Long turn" });
    const signal = await entered.promise;
    const compacting = actor.compact("sess-compact-obj", {
      delivery: { deliveryId: "del-compact-1" },
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(signal?.aborted).toBe(false);
    release.resolve();
    const [turnRes, compactRes] = await Promise.all([running, compacting]);
    expect(turnRes.cancelled).toBeUndefined();
    expect(turnRes.settledTurn?.output).toBe("Finished turn cleanly.");
    expect(compactRes.status).toBe("idle");
  });

  it("flushes stored progress deltas arriving after the opening checkpoint before model completion", async () => {
    const firstChunkDelivered = Promise.withResolvers<void>();
    const releaseSecondChunk = Promise.withResolvers<void>();
    const drainedLines: StoredLine[] = [];
    const lines = {
      async drain(record: SessionRecord) {
        for (const entry of record.pendingLines ?? []) {
          const line = JSON.parse(
            Buffer.from(entry.encoded, "base64").toString("utf8"),
          ) as StoredLine;
          drainedLines.push(line);
          if (
            "progress" in line &&
            typeof line.progress === "object" &&
            line.progress !== null &&
            Reflect.get(line.progress, "type") === "content.delta"
          ) {
            firstChunkDelivered.resolve();
          }
        }
      },
      emitProgress() {},
    };
    const core = createCoreAgent({
      model: new MockLanguageModelV4({
        doStream: async () => ({
          stream: new ReadableStream({
            async start(controller) {
              controller.enqueue({ id: "t-1", type: "text-start" });
              await new Promise((resolve) => setTimeout(resolve, 20));
              controller.enqueue({ delta: "chunk-1", id: "t-1", type: "text-delta" });
              await releaseSecondChunk.promise;
              controller.enqueue({ delta: "chunk-2", id: "t-1", type: "text-delta" });
              controller.enqueue({ id: "t-1", type: "text-end" });
              controller.enqueue({
                finishReason: { raw: undefined, unified: "stop" },
                type: "finish",
                usage: {
                  inputTokens: {
                    cacheRead: undefined,
                    cacheWrite: undefined,
                    noCache: 1,
                    total: 1,
                  },
                  outputTokens: {
                    reasoning: undefined,
                    text: 2,
                    total: 2,
                  },
                },
              });
              controller.close();
            },
          }),
        }),
      }),
      modelContextWindowTokens: 128_000,
      name: "stored-progress-stream",
    });
    const actor = createFencedActorRuntime({
      agent: core.agent,
      lines,
      openOnModelStart: true,
      resolveModel: core.resolveModel,
      storage: createMemoryStorage(),
      storeProgress: true,
      tools: core.tools,
    });
    const running = actor.deliver("sess-stored-progress", { message: "stream me" });
    try {
      await Promise.race([
        firstChunkDelivered.promise,
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error("Delta was buffered until completion")), 1_000),
        ),
      ]);
      expect(
        drainedLines.some(
          (line) =>
            "progress" in line &&
            typeof line.progress === "object" &&
            line.progress !== null &&
            Reflect.get(line.progress, "type") === "content.delta",
        ),
      ).toBe(true);
    } finally {
      releaseSecondChunk.resolve();
      await running;
    }
  });
});
