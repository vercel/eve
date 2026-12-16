import { describe, expect, it } from "vitest";
import { z } from "#compiled/zod/index.js";

import type { WorldPort } from "#hosts/world/world-port.js";
import { createWorldAgentRuntime } from "#hosts/world/world-subagents.js";
import { createScriptedModel } from "#testing/scripted-model.js";
import { createSimulatedWorld } from "#testing/simulated-world.js";
import { defineTool } from "#tools/definition.js";

const wsClose1000 = () =>
  Object.assign(new Error("WebSocket closed with code 1000"), { code: 1000 });

async function collectStreamTypes(
  runtime: ReturnType<typeof createWorldAgentRuntime>,
  sessionId: string,
): Promise<{ readonly events: string[]; readonly text: string }> {
  const events: string[] = [];
  const raw: string[] = [];
  for await (const event of runtime.stream(sessionId, { follow: false })) {
    events.push(
      event.type === "delivery.settled" ? `${event.type}:${event.data.outcome}` : event.type,
    );
    raw.push(JSON.stringify(event));
  }
  return { events, text: raw.join("\n") };
}

describe("WorldActor recovery and back-to-back admission", () => {
  it("acquires a new fence for a back-to-back turn arriving while a released drive is flushing", async () => {
    const world: WorldPort = createSimulatedWorld({ now: () => Date.now() }).world;
    const flushEntered = Promise.withResolvers<void>();
    const releaseFlush = Promise.withResolvers<void>();
    let stepWrites = 0;
    let pausedReleaseFlush = false;

    const pauseOnReleaseFlush = async () => {
      if (stepWrites >= 3 && !pausedReleaseFlush) {
        pausedReleaseFlush = true;
        flushEntered.resolve();
        await releaseFlush.promise;
      }
    };

    const wrappedWorld: WorldPort = {
      ...world,
      events: {
        ...world.events,
        create: async (runId, data, params) => {
          const result = await world.events.create(runId, data, params);
          if (data.eventType === "step_started") stepWrites += 1;
          return result;
        },
      },
      streams: {
        ...world.streams,
        write: async (runId, name, chunk) => {
          await pauseOnReleaseFlush();
          return world.streams.write(runId, name, chunk);
        },
        writeMulti: async (runId, name, chunks) => {
          await pauseOnReleaseFlush();
          return world.streams.writeMulti!(runId, name, chunks);
        },
      },
    };

    let modelCalls = 0;
    const runtime = createWorldAgentRuntime(
      {
        model: createScriptedModel(() => {
          modelCalls += 1;
          return modelCalls === 1 ? "First reply." : "Second reply.";
        }).model,
        modelContextWindowTokens: 128_000,
        name: "back-to-back-agent",
      },
      { world: wrappedWorld },
    );

    const turn1Promise = runtime.deliver("s-back-to-back", { message: "Turn 1" });
    await flushEntered.promise;

    const turn2Promise = runtime.deliver("s-back-to-back", { message: "Turn 2" });
    releaseFlush.resolve();

    const [turn1, turn2] = await Promise.all([turn1Promise, turn2Promise]);
    expect(turn1.settledTurn?.output).toBe("First reply.");
    expect(turn2.settledTurn?.output).toBe("Second reply.");
    expect(turn2.queuedOnly).toBe(false);
    expect(turn2.fence).toBeGreaterThan(turn1.fence);
    expect(modelCalls).toBe(2);

    const { events, text } = await collectStreamTypes(runtime, "s-back-to-back");
    expect(events.filter((e) => e === "delivery.settled:handled")).toHaveLength(2);
    expect(text).toContain("First reply.");
    expect(text).toContain("Second reply.");
  });

  it("does not take a new fence or replay the stream for a cold backstop after publication", async () => {
    const { queued, world } = createSimulatedWorld({ now: Date.now });
    const agent = {
      model: createScriptedModel(["Done."]).model,
      modelContextWindowTokens: 128_000,
    };
    const original = createWorldAgentRuntime(agent, { world });
    const completed = await original.deliver("published", { message: "Run" });
    let pages = 0;
    const port: WorldPort = world;
    const cold = createWorldAgentRuntime(agent, {
      world: {
        ...port,
        streams: {
          ...port.streams,
          getChunks(...args) {
            pages++;
            return port.streams.getChunks(...args);
          },
        },
      },
    });
    await cold.handleQueueMessage(queued.at(-1)!.message);
    expect((await cold.getRecord("published"))?.fence).toBe(completed.fence);
    expect(pages).toBe(0);
  });

  it("reconciles a post-commit WebSocket 1000 close without rerunning committed work or adding hot-path list reads", async () => {
    const world: WorldPort = createSimulatedWorld({ now: () => Date.now() }).world;
    let listCalls = 0;
    let stepWrites = 0;
    let injectedClose = false;

    const wrappedWorld: WorldPort = {
      ...world,
      events: {
        ...world.events,
        create: async (runId, data, params) => {
          const result = await world.events.create(runId, data, params);
          if (data.eventType === "step_started") {
            stepWrites += 1;
            if (stepWrites === 3 && !injectedClose) {
              injectedClose = true;
              throw wsClose1000();
            }
          }
          return result;
        },
        list: async (params) => {
          listCalls += 1;
          return world.events.list(params);
        },
      },
    };

    let modelCalls = 0;
    let toolCalls = 0;
    const runtime = createWorldAgentRuntime(
      {
        model: createScriptedModel(() => {
          modelCalls += 1;
          if (modelCalls === 1) {
            return { toolCall: { id: "t-1", input: {}, name: "work" } };
          }
          return "Committed reply.";
        }).model,
        modelContextWindowTokens: 128_000,
        name: "post-commit-agent",
        tools: {
          work: defineTool({
            description: "One-shot side effect.",
            execute: async () => {
              toolCalls += 1;
              return { ok: true };
            },
            inputSchema: z.object({}),
          }),
        },
      },
      { world: wrappedWorld },
    );

    const result = await runtime.deliver("s-post-commit", { message: "Run once" });
    expect(injectedClose).toBe(true);
    expect(result.settledTurn?.output).toBe("Committed reply.");
    expect(modelCalls).toBe(2);
    expect(toolCalls).toBe(1);

    const { events, text } = await collectStreamTypes(runtime, "s-post-commit");
    expect(events).toContain("delivery.settled:handled");
    expect(text).toContain("Committed reply.");

    const listsBeforeCleanTurn = listCalls;
    const clean = await runtime.deliver("s-post-commit", { message: "Clean turn" });
    expect(clean.settledTurn?.output).toBe("Committed reply.");
    expect(listCalls).toBe(listsBeforeCleanTurn);
  });

  it("recovers unpublished stagedLines on an idle session via handleQueueMessage without rerunning committed work", async () => {
    const { queued, world: simulated } = createSimulatedWorld({
      now: () => Date.now(),
      queueHold: true,
    });
    const world: WorldPort = simulated;
    let stepWrites = 0;
    let workerADead = false;

    const dyingWorld: WorldPort = {
      ...world,
      events: {
        ...world.events,
        create: async (runId, data, params) => {
          if (workerADead) throw wsClose1000();
          const result = await world.events.create(runId, data, params);
          if (data.eventType === "step_started") {
            stepWrites += 1;
            if (stepWrites === 3) {
              workerADead = true;
              throw wsClose1000();
            }
          }
          return result;
        },
        list: async (params) => {
          if (workerADead) throw wsClose1000();
          return world.events.list(params);
        },
      },
    };

    let modelCalls = 0;
    const makeAgent = () => ({
      model: createScriptedModel(() => {
        modelCalls += 1;
        return "Stranded reply.";
      }).model,
      modelContextWindowTokens: 128_000,
      name: "queue-recovery-agent",
    });

    const workerA = createWorldAgentRuntime(makeAgent(), {
      agentKey: "agent-recovery",
      world: dyingWorld,
    });
    const workerB = createWorldAgentRuntime(makeAgent(), {
      agentKey: "agent-recovery",
      world,
    });
    const wrongKeyWorker = createWorldAgentRuntime(makeAgent(), {
      agentKey: "agent-other",
      world,
    });

    await expect(workerA.deliver("s-idle-recovery", { message: "Hello" })).rejects.toThrow(
      /WebSocket closed with code 1000/,
    );
    expect(modelCalls).toBe(1);

    const mid = await workerB.getRecord("s-idle-recovery");
    expect(mid?.ownerId).toBeUndefined();
    expect(mid?.pendingInputs).toEqual([]);
    expect(mid?.stagedLines?.length ?? 0).toBeGreaterThan(0);
    expect((await collectStreamTypes(workerB, "s-idle-recovery")).events).not.toContain(
      "delivery.settled:handled",
    );
    expect(queued.length).toBeGreaterThan(0);

    const wakeMsg = queued.at(-1)!.message;
    await wrongKeyWorker.handleQueueMessage(wakeMsg);
    expect((await collectStreamTypes(workerB, "s-idle-recovery")).events).not.toContain(
      "delivery.settled:handled",
    );

    await workerB.handleQueueMessage(wakeMsg);
    expect(modelCalls).toBe(1);

    const { events, text } = await collectStreamTypes(workerB, "s-idle-recovery");
    expect(events).toContain("delivery.settled:handled");
    expect(text).toContain("Stranded reply.");

    const record = await workerB.getRecord("s-idle-recovery");
    expect(record?.ownerId).toBeUndefined();
    expect(record?.stagedLines).toBeUndefined();
    expect(record?.streamSeek?.seq).toBe(record?.nextLineSeq);
  });

  it("rethrows pre-commit write failures and definite rejections without suppressing them, and recovers uncommitted work on queue wake", async () => {
    let clock = 1_000_000;
    const { queued, world: simulated } = createSimulatedWorld({ now: () => clock });
    const world: WorldPort = simulated;
    let stepWrites = 0;
    let preCommitFailed = false;
    let listCallsAfterRejection = 0;
    let countingRejectLists = false;

    const flakyWorld: WorldPort = {
      ...world,
      events: {
        ...world.events,
        create: async (runId, data, params) => {
          if (data.eventType === "step_started") {
            stepWrites += 1;
            if (stepWrites === 3 && !preCommitFailed) {
              preCommitFailed = true;
              throw wsClose1000();
            }
          }
          return world.events.create(runId, data, params);
        },
        list: async (params) => {
          if (countingRejectLists) listCallsAfterRejection += 1;
          return world.events.list(params);
        },
      },
    };

    let modelCalls = 0;
    const makeAgent = () => ({
      model: createScriptedModel(() => {
        modelCalls += 1;
        return modelCalls === 1 ? "Lost pre-commit." : "Recovered reply.";
      }).model,
      modelContextWindowTokens: 128_000,
      name: "pre-commit-agent",
    });

    const workerA = createWorldAgentRuntime(makeAgent(), {
      now: () => clock,
      world: flakyWorld,
    });
    const workerB = createWorldAgentRuntime(makeAgent(), {
      now: () => clock,
      world,
    });

    await expect(workerA.deliver("s-pre-commit", { message: "Try" })).rejects.toThrow(
      /WebSocket closed with code 1000/,
    );
    expect(preCommitFailed).toBe(true);
    expect(modelCalls).toBe(1);
    expect(queued.length).toBeGreaterThan(0);

    clock += 60_000;
    await workerB.handleQueueMessage(queued.at(-1)!.message);
    expect(modelCalls).toBe(2);

    const { events, text } = await collectStreamTypes(workerB, "s-pre-commit");
    expect(events).toContain("delivery.settled:handled");
    expect(text).toContain("Recovered reply.");

    const rejectWorld: WorldPort = {
      ...world,
      events: {
        ...world.events,
        create: async (runId, data, params) => {
          if (data.eventType === "step_started") {
            throw Object.assign(new Error("Bad Request"), { status: 400 });
          }
          return world.events.create(runId, data, params);
        },
        list: async (params) => {
          if (countingRejectLists) listCallsAfterRejection += 1;
          return world.events.list(params);
        },
      },
    };
    const rejectWorker = createWorldAgentRuntime(makeAgent(), {
      now: () => clock,
      world: rejectWorld,
    });
    countingRejectLists = true;
    await expect(rejectWorker.deliver("s-bad-request", { message: "Fail" })).rejects.toThrow(
      /Bad Request/,
    );
    expect(listCallsAfterRejection).toBe(0);
  });
  it("does not rewrite already-flushed stagedLines or drift streamSeek.chunkIndex on a clean cold successor, while keeping warm turns free of getInfo", async () => {
    const { streamChunks, world } = createSimulatedWorld({ now: () => Date.now() });
    let getInfoCalls = 0;
    const spiedWorld: WorldPort = {
      ...world,
      streams: {
        ...world.streams,
        getInfo: async (runId, name) => {
          getInfoCalls += 1;
          return world.streams.getInfo(runId, name);
        },
      },
    };

    const makeAgent = () => ({
      model: createScriptedModel(["Turn 1 reply.", "Turn 2 reply.", "Turn 3 reply."]).model,
      modelContextWindowTokens: 128_000,
      name: "cold-successor-agent",
    });

    const workerA = createWorldAgentRuntime(makeAgent(), {
      agentKey: "agent-cold",
      world: spiedWorld,
    });
    const t1 = await workerA.deliver("s-cold-successor", { message: "One" });
    expect(t1.settledTurn?.output).toBe("Turn 1 reply.");

    const runId = (await workerA.runIdOf("s-cold-successor"))!;
    const streamName = `strm_${runId.slice("wrun_".length)}_eve`;
    const rec1 = (await workerA.getRecord("s-cold-successor"))!;
    expect(rec1.stagedLines?.length ?? 0).toBeGreaterThan(0);
    expect(streamChunks(runId, streamName)).toHaveLength(rec1.nextLineSeq!);

    const workerB = createWorldAgentRuntime(
      {
        model: createScriptedModel(["Turn 2 reply.", "Turn 3 reply."]).model,
        modelContextWindowTokens: 128_000,
        name: "cold-successor-agent",
      },
      { agentKey: "agent-cold", world: spiedWorld },
    );
    const t2 = await workerB.deliver("s-cold-successor", { message: "Two" });
    expect(t2.settledTurn?.output).toBe("Turn 2 reply.");

    const rec2 = (await workerB.getRecord("s-cold-successor"))!;
    expect(streamChunks(runId, streamName)).toHaveLength(rec2.nextLineSeq!);
    expect(rec2.streamSeek).toBeDefined();
    expect(rec2.streamSeek!.chunkIndex).toBe(rec2.streamSeek!.seq);

    const getInfoBeforeWarm = getInfoCalls;
    const t3 = await workerB.deliver("s-cold-successor", { message: "Three" });
    expect(t3.settledTurn?.output).toBe("Turn 3 reply.");
    expect(getInfoCalls).toBe(getInfoBeforeWarm);

    const rec3 = (await workerB.getRecord("s-cold-successor"))!;
    expect(streamChunks(runId, streamName)).toHaveLength(rec3.nextLineSeq!);
    expect(rec3.streamSeek!.chunkIndex).toBe(rec3.streamSeek!.seq);
  });

  it.each(["queue", "deliver"])(
    "recovers a missing stream before first flush on %s",
    async (mode) => {
      const {
        queued,
        streamChunks,
        world: simulated,
      } = createSimulatedWorld({ now: Date.now, queueHold: true });
      const world: WorldPort = simulated;
      let stepWrites = 0;
      let workerADead = false;

      const dyingWorld: WorldPort = {
        ...world,
        events: {
          ...world.events,
          create: async (runId, data, params) => {
            if (workerADead) throw wsClose1000();
            const result = await world.events.create(runId, data, params);
            if (data.eventType === "step_started") {
              stepWrites += 1;
              if (stepWrites === 2) {
                workerADead = true;
                throw wsClose1000();
              }
            }
            return result;
          },
          list: async (params) => {
            if (workerADead) throw wsClose1000();
            return world.events.list(params);
          },
        },
      };

      const strictMissingStreamWorld: WorldPort = {
        ...world,
        streams: {
          ...world.streams,
          getInfo: async (runId, name) => {
            const info = await world.streams.getInfo(runId, name);
            if (info.tailIndex < 0) {
              throw Object.assign(new Error(`Stream "${name}" not found`), {
                name: "StreamNotFoundError",
                status: 404,
              });
            }
            return info;
          },
        },
      };

      let calls = 0;
      const agent = {
        model: createScriptedModel(() => (++calls === 1 ? "Stranded." : "Fresh.")).model,
        modelContextWindowTokens: 128_000,
      };
      const workerA = createWorldAgentRuntime(agent, { liveProgress: false, world: dyingWorld });
      const workerB = createWorldAgentRuntime(agent, {
        liveProgress: false,
        world: strictMissingStreamWorld,
      });
      const id = "missing-stream";
      await expect(workerA.deliver(id, { message: "First" })).rejects.toThrow(/WebSocket closed/);
      const runId = (await workerB.runIdOf(id))!;
      const streamName = `strm_${runId.slice("wrun_".length)}_eve`;
      expect(streamChunks(runId, streamName)).toHaveLength(0);
      if (mode === "queue") await workerB.handleQueueMessage(queued.at(-1)!.message);
      else
        expect((await workerB.deliver(id, { message: "Next" })).settledTurn?.output).toBe("Fresh.");
      const { events, text } = await collectStreamTypes(workerB, id);
      expect(text).toContain("Stranded.");
      expect(calls).toBe(mode === "queue" ? 1 : 2);
      expect(events.filter((e) => e === "delivery.settled:handled")).toHaveLength(calls);
      const record = (await workerB.getRecord(id))!;
      expect(record.streamSeek!.chunkIndex).toBe(record.streamSeek!.seq + 1);
    },
  );
});
