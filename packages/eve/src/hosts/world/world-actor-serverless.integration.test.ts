import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { LanguageModelV3StreamPart } from "@ai-sdk/provider";
import { createWorld as createLocalWorld } from "@workflow/world-local";
import { createWorld as createPostgresWorld } from "@workflow/world-postgres";
import { MockLanguageModelV3 } from "ai/test";
import { afterEach, describe, expect, it } from "vitest";

import type { QueueOptions, World } from "#compiled/@workflow/world/index.js";
import { z } from "#compiled/zod/index.js";
import { defineBuiltinDurableTool } from "#hosts/fenced/durable-tools.js";
import type { WorldActorRuntime } from "#hosts/world/world-actor.js";
import { createWorldAgentRuntime, type WorldAgentRuntime } from "#hosts/world/world-subagents.js";
import { storedProjection } from "#harness/session-machine/view.js";
import { migrateWorkflowPostgres, openTestPostgres } from "#testing/pglite-pool.js";
import { createScriptedModel } from "#testing/scripted-model.js";
import { createStreamChecker } from "#protocol/session-events/checker.js";
import { defineTool } from "#tools/definition.js";

const MASTER = new Uint8Array(32).fill(9);
const keyFor = async (runId: string) => {
  const base = await crypto.subtle.importKey("raw", MASTER, "HKDF", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits(
    {
      hash: "SHA-256",
      info: new TextEncoder().encode(runId),
      name: "HKDF",
      salt: new Uint8Array(),
    },
    base,
    256,
  );
  return new Uint8Array(bits);
};

const sid = (name: string) => `${name}-${crypto.randomUUID().slice(0, 8)}`;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function localWorld(): { readonly world: World; readonly dataDir: string } {
  const dataDir = mkdtempSync(join(tmpdir(), "eve-world-serverless-"));
  const world = createLocalWorld({ dataDir }) as World;
  cleanups.push(async () => {
    await world.close?.();
    rmSync(dataDir, { force: true, recursive: true });
  });
  return { dataDir, world };
}

const rawLocal = (dataDir: string) =>
  Buffer.concat(readdirSync(dataDir).map((file) => readFileSync(join(dataDir, file))));

async function until<T>(read: () => Promise<T | undefined>, label: string, ms = 15_000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const value = await read();
    if (value !== undefined) return value;
    await sleep(20);
  }
  throw new Error(`Timed out waiting for ${label}.`);
}

async function latestTurn(runtime: WorldActorRuntime, sessionId: string) {
  const record = await runtime.getRecord(sessionId);
  const view = storedProjection(record?.state).view;
  const turnId = view.session.latestTurnId;
  return { record, turn: turnId === undefined ? undefined : view.turns[turnId], view };
}

async function settledOutcome(runtime: WorldActorRuntime, sessionId: string) {
  return until(async () => {
    const { record, turn } = await latestTurn(runtime, sessionId);
    return record?.ownerId === undefined &&
      record?.pendingInputs.length === 0 &&
      record.hasRunnableWork !== true &&
      turn?.outcome !== undefined
      ? turn.outcome
      : undefined;
  }, `session "${sessionId}" to settle`);
}

async function checkedReplay(runtime: WorldActorRuntime, sessionId: string) {
  const checker = createStreamChecker();
  const violations: unknown[] = [];
  const types: string[] = [];
  for await (const { line, seq } of runtime.lines(sessionId, { follow: false })) {
    violations.push(...checker.check(line, seq));
    if ("facts" in line) for (const fact of line.facts) types.push((fact as { type: string }).type);
    else types.push((line.progress as { type: string }).type);
  }
  return { types, violations };
}

function gatedTextModel(parts: readonly string[], gate: Promise<void>) {
  return new MockLanguageModelV3({
    doStream: async () => ({
      stream: new ReadableStream<LanguageModelV3StreamPart>({
        async start(controller) {
          controller.enqueue({ type: "stream-start", warnings: [] });
          controller.enqueue({ id: "t-1", type: "text-start" });
          controller.enqueue({ delta: parts[0]!, id: "t-1", type: "text-delta" });
          await gate;
          for (const part of parts.slice(1)) {
            controller.enqueue({ delta: part, id: "t-1", type: "text-delta" });
          }
          controller.enqueue({ id: "t-1", type: "text-end" });
          controller.enqueue({
            finishReason: { raw: "stop", unified: "stop" },
            type: "finish",
            usage: {
              inputTokens: { cacheRead: 0, cacheWrite: 0, noCache: 1, total: 1 },
              outputTokens: { reasoning: 0, text: 1, total: 1 },
            },
          });
          controller.close();
        },
      }),
    }),
  });
}

const echo = (name: string) => ({
  instructions: "Echo.",
  model: createScriptedModel((_options, n) => `${name} reply ${n}`).model,
  modelContextWindowTokens: 128_000,
  name,
});

describe("WorldActor serverless lifecycle on @workflow/world-local", () => {
  it("streams content.delta live before turn.settled, tagged with the lease epoch, and both live and replay pass the v27 checker", async () => {
    const { world } = localWorld();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const agent = {
      instructions: "Stream.",
      model: gatedTextModel(["Hel", "lo ", "world"], gate),
      modelContextWindowTokens: 128_000,
      name: "live",
    };
    const sessionId = sid("live");
    const writer = createWorldAgentRuntime(agent, { world });
    const reader = createWorldAgentRuntime(agent, { world });
    const delivered = writer.deliver(sessionId, { message: "Say hello" });
    await until(() => reader.runIdOf(sessionId), "the run");
    const live = new AbortController();
    const seen: { readonly type: string; readonly epoch: number }[] = [];
    const checker = createStreamChecker();
    const violations: unknown[] = [];
    let settledBeforeDelta = false;
    const follow = (async () => {
      for await (const { epoch, line, seq } of reader.lines(sessionId, { signal: live.signal })) {
        violations.push(...checker.check(line, seq));
        const types =
          "facts" in line
            ? line.facts.map((fact) => (fact as { type: string }).type)
            : [(line.progress as { type: string }).type];
        for (const type of types) {
          if (
            type === "content.delta" &&
            seen.length > 0 &&
            seen.every((e) => e.type !== "content.delta")
          ) {
            settledBeforeDelta = seen.some((e) => e.type === "turn.settled");
            release();
          }
          seen.push({ epoch, type });
          if (type === "turn.settled") live.abort();
        }
      }
    })();
    const result = await delivered;
    await follow;
    expect(result.settledTurn?.output).toBe("Hello world");
    expect(settledBeforeDelta).toBe(false);
    const deltas = seen.filter(({ type }) => type === "content.delta");
    expect(deltas.length).toBeGreaterThanOrEqual(3);
    expect(seen.findIndex(({ type }) => type === "content.delta")).toBeLessThan(
      seen.findIndex(({ type }) => type === "turn.settled"),
    );
    expect(new Set(seen.map(({ epoch }) => epoch))).toEqual(new Set([result.fence]));
    expect(violations).toEqual([]);
    const replay = await checkedReplay(reader, sessionId);
    expect(replay.violations).toEqual([]);
    expect(replay.types.filter((type) => type === "content.delta")).toHaveLength(deltas.length);
  });

  it("drives a queued delivery through registerHandler when runInRequest is off", async () => {
    const { world } = localWorld();
    const runtime = createWorldAgentRuntime(echo("queued"), { runInRequest: false, world });
    expect(runtime.registerQueueHandler()).toBe(true);
    const sessionId = sid("queued");
    const queued = await runtime.deliver(sessionId, { message: "via queue" });
    expect(queued.queuedOnly).toBe(true);
    expect(await settledOutcome(runtime, sessionId)).toBe("completed");
    const { record } = await latestTurn(runtime, sessionId);
    expect(record?.deliveredIds).toHaveLength(1);
    expect((await checkedReplay(runtime, sessionId)).violations).toEqual([]);
  });

  it("wakes a parked ctx.sleep with a delayed, idempotency-keyed queue message instead of scanDueAlarms", async () => {
    const { world } = localWorld();
    const sends: QueueOptions[] = [];
    const observed: World = {
      ...world,
      queue: (name, message, options) => {
        sends.push(options ?? {});
        return world.queue(name, message, options);
      },
    };
    const runtime = createWorldAgentRuntime(
      {
        instructions: "Nap.",
        model: createScriptedModel([
          { toolCall: { id: "nap-1", input: {}, name: "nap" } },
          "Rested.",
        ]).model,
        modelContextWindowTokens: 128_000,
        name: "napper",
        tools: {
          nap: defineBuiltinDurableTool({
            description: "Nap a second.",
            inputSchema: z.object({}),
            run: async (_input, ctx) => {
              await ctx.sleep(1_000);
              return "rested";
            },
          }),
        },
      },
      { world: observed },
    );
    runtime.registerQueueHandler();
    const sessionId = sid("nap");
    const parked = await runtime.deliver(sessionId, { message: "Take a nap" });
    expect(parked.status).toBe("parked");
    const runId = await runtime.runIdOf(sessionId);
    const alarm = sends.find(
      (options) => options.idempotencyKey === `wake:${runId}:${parked.wakeAt}`,
    );
    expect(alarm?.delaySeconds).toBe(1);
    expect(await settledOutcome(runtime, sessionId)).toBe("completed");
    expect((await latestTurn(runtime, sessionId)).record?.wakeAt).toBeUndefined();
  });

  it("finishes a turn whose in-request worker died, from the delayed companion backstop", async () => {
    const { world } = localWorld();
    let partitioned = false;
    const dead = new Proxy(world, {
      get(target, key, receiver) {
        const value = Reflect.get(target, key, receiver) as unknown;
        if (key === "events" || key === "streams") {
          return new Proxy(value as object, {
            get(inner, method, innerReceiver) {
              const fn = Reflect.get(inner, method, innerReceiver) as unknown;
              if (typeof fn !== "function") return fn;
              return (...args: unknown[]) =>
                partitioned
                  ? Promise.reject(new Error("simulated SIGKILL"))
                  : (fn as (...a: unknown[]) => unknown).apply(inner, args);
            },
          });
        }
        return value;
      },
    }) as World;
    const hanging = new MockLanguageModelV3({
      doStream: async () => {
        partitioned = true;
        return await new Promise<never>(() => undefined);
      },
    });
    const sends: QueueOptions[] = [];
    const sender: World = {
      ...dead,
      queue: (name, message, options) => {
        sends.push(options ?? {});
        return world.queue(name, message, options);
      },
    };
    const doomed = createWorldAgentRuntime(
      { ...echo("doomed"), model: hanging },
      { leaseMs: 1_000, world: sender },
    );
    const survivor = createWorldAgentRuntime(echo("survivor"), { leaseMs: 1_000, world });
    survivor.registerQueueHandler();
    const sessionId = sid("backstop");
    void doomed.deliver(sessionId, { message: "please finish" }).catch(() => undefined);
    await until(async () => (partitioned ? true : undefined), "the doomed model call");
    expect(
      sends.find((options) => options.idempotencyKey?.startsWith("backstop:"))?.delaySeconds,
    ).toBe(1);
    expect(await settledOutcome(survivor, sessionId)).toBe("completed");
    const { turn, record } = await latestTurn(survivor, sessionId);
    expect(turn?.outcome).toBe("completed");
    expect(record?.fence).toBe(2);
    expect((await checkedReplay(survivor, sessionId)).violations).toEqual([]);
  });

  it("hands over at the maxDuration deadline and the queue finishes the turn", async () => {
    const { world } = localWorld();
    const make = () =>
      createWorldAgentRuntime(
        {
          instructions: "Look, then answer.",
          model: createScriptedModel([
            { toolCall: { id: "look-1", input: {}, name: "look" } },
            "Looked.",
          ]).model,
          modelContextWindowTokens: 128_000,
          name: "handover",
          tools: {
            look: defineTool({
              description: "Look.",
              execute: async () => "seen",
              inputSchema: z.object({}),
            }),
          },
        },
        { world },
      );
    const runtime = make();
    make().registerQueueHandler();
    const sessionId = sid("handover");
    const first = await runtime.deliver(sessionId, { message: "go" }, { deadlineAt: Date.now() });
    expect(first.handover).toBe(true);
    expect(first.status).toBe("running");
    expect(await settledOutcome(runtime, sessionId)).toBe("completed");
    const replay = await checkedReplay(runtime, sessionId);
    expect(replay.violations).toEqual([]);
    expect(replay.types.filter((type) => type === "turn.started")).toHaveLength(1);
  });

  it("fails the turn closed after three consecutive maxDuration cutoffs (poison-pill guard)", async () => {
    const { world } = localWorld();
    let starts = 0;
    const runtime = createWorldAgentRuntime(
      {
        instructions: "Always call slow.",
        model: createScriptedModel((_options, n) => ({
          toolCall: { id: `slow-${n}`, input: {}, name: "slow" },
        })).model,
        modelContextWindowTokens: 128_000,
        name: "poison",
        tools: {
          slow: defineTool({
            description: "Slow.",
            execute: async () => {
              starts += 1;
              await sleep(2_000);
              return "late";
            },
            inputSchema: z.object({}),
          }),
        },
      },
      { handoverReserveMs: 300, maxDurationMs: 400, world },
    );
    runtime.registerQueueHandler();
    const sessionId = sid("poison");
    const first = await runtime.deliver(sessionId, { message: "go slow" });
    expect(first.handover).toBe(true);
    expect(await settledOutcome(runtime, sessionId)).toBe("failed");
    const { turn, record } = await latestTurn(runtime, sessionId);
    expect(turn?.error?.code).toMatch(/TURN_DEADLINE_EXCEEDED|STEP_INTERRUPTED/);
    expect(record?.consecutiveCutoffs).toBeUndefined();
    expect(starts).toBeLessThanOrEqual(3);
    await sleep(2_100);
    expect((await checkedReplay(runtime, sessionId)).violations).toEqual([]);
  });

  it("holds its drive message with experimental_queueHold and runs it in the request", async () => {
    const { world } = localWorld();
    const sends: QueueOptions[] = [];
    let consumed = 0;
    const holding: World = {
      ...world,
      capabilities: { ...world.capabilities, experimental_queueHold: true },
      queue: async (name, message, options) => {
        sends.push(options ?? {});
        if (options?.experimental_hold === undefined) return world.queue(name, message, options);
        return {
          experimental_hold: {
            async consume(handler) {
              consumed += 1;
              await handler(message, {
                attempt: 1,
                messageId: "msg_held" as never,
                queueName: name,
              });
            },
            leaseExpiresAt: new Date(Date.now() + 30_000),
            messageId: "msg_held" as never,
            release: async () => undefined,
            status: "held",
          },
          messageId: "msg_held" as never,
        };
      },
    };
    const runtime = createWorldAgentRuntime(echo("held"), { world: holding });
    const sessionId = sid("held");
    const result = await runtime.deliver(sessionId, { message: "hold it" });
    expect(result.settledTurn?.output).toBe("held reply 1");
    expect(consumed).toBe(1);
    expect(sends.map((options) => options.experimental_hold)).toEqual([true]);
    expect(sends.some((options) => options.delaySeconds !== undefined)).toBe(false);
  });

  it("acquires and releases openEventsChannel around every drive", async () => {
    const { world } = localWorld();
    const opened: string[] = [];
    let held = 0;
    const runtime = createWorldAgentRuntime(echo("ws"), {
      openEventsChannel: (runId) => {
        opened.push(runId);
        held += 1;
        return () => (held -= 1);
      },
      world,
    });
    const sessionId = sid("ws");
    await runtime.deliver(sessionId, { message: "one" });
    await runtime.deliver(sessionId, { message: "two" });
    expect(opened).toEqual([
      (await runtime.runIdOf(sessionId))!,
      (await runtime.runIdOf(sessionId))!,
    ]);
    expect(held).toBe(0);
  });
});

function blobSuite(
  name: string,
  open: () => Promise<{ world: World; raw: () => Promise<Buffer>; close: () => Promise<void> }>,
) {
  it(`offloads >300 KB payloads to eve-blob streams on ${name}, sealed when encrypted, and hydrates them`, async () => {
    const backend = await open();
    cleanups.push(backend.close);
    const audit = async (encrypted: boolean) => {
      const secret = `BLOB-SECRET-${encrypted ? "ENC" : "PLAIN"}-${crypto.randomUUID().slice(0, 8)}`;
      const big = `${secret}:${"x".repeat(320_000)}`;
      const prompts: string[] = [];
      const agent = () => ({
        instructions: "Fetch big things.",
        model: createScriptedModel((options, n) => {
          prompts.push(JSON.stringify(options.prompt));
          return n === 1
            ? { toolCall: { id: "big-1", input: {}, name: "fetch_big" } }
            : `Got ${prompts.at(-1)!.includes(secret) ? "it" : "nothing"}.`;
        }).model,
        modelContextWindowTokens: 1_000_000,
        name: "blob",
        tools: {
          fetch_big: defineTool({
            description: "Fetch a big document.",
            execute: async () => big,
            inputSchema: z.object({}),
          }),
        },
      });
      const options = {
        ...(encrypted && { getEncryptionKeyForRun: keyFor }),
        world: backend.world,
      };
      const sessionId = sid("blob");
      const first = await createWorldAgentRuntime(agent(), options).deliver(sessionId, {
        message: `Fetch it. ${"y".repeat(300_000)}`,
      });
      expect(first.settledTurn?.output).toBe("Got it.");
      const reopened = createWorldAgentRuntime(agent(), options);
      const second = await reopened.deliver(sessionId, { message: "Still there?" });
      expect(second.settledTurn?.output).toBe("Got it.");
      const runId = (await reopened.runIdOf(sessionId))!;
      const blobs = (await backend.world.streams.list(runId)).filter((stream) =>
        stream.startsWith("eve-blob-"),
      );
      expect(blobs.length).toBeGreaterThan(0);
      expect((await checkedReplay(reopened, sessionId)).violations).toEqual([]);
      return (await backend.raw()).includes(Buffer.from(secret));
    };
    expect(await audit(true)).toBe(false);
    expect(await audit(false)).toBe(true);
  }, 60_000);
}

describe("WorldActor large-payload offloading", () => {
  blobSuite("@workflow/world-local (SQLite)", async () => {
    const { dataDir, world } = localWorld();
    return { close: async () => undefined, raw: async () => rawLocal(dataDir), world };
  });
  blobSuite("@workflow/world-postgres (PGlite)", async () => {
    const postgres = await openTestPostgres();
    await migrateWorkflowPostgres(postgres.pool);
    const world = createPostgresWorld({ pool: postgres.pool, skipWorkers: true }) as World;
    return {
      async close() {
        await world.close?.();
        await postgres.close();
      },
      async raw() {
        const { rows: tables } = await postgres.pool.query<{ table_name: string }>(
          "SELECT table_name FROM information_schema.tables WHERE table_schema = 'workflow'",
        );
        const parts: Buffer[] = [];
        for (const { table_name } of tables) {
          const { rows } = await postgres.pool.query(`SELECT * FROM "workflow"."${table_name}"`);
          for (const row of rows) {
            for (const value of Object.values(row as Record<string, unknown>)) {
              parts.push(Buffer.isBuffer(value) ? value : Buffer.from(JSON.stringify(value) ?? ""));
            }
          }
        }
        return Buffer.concat(parts);
      },
      world,
    };
  });
});

describe("World-native subagents", () => {
  const said = (opts: { readonly prompt: unknown }, marker: string) =>
    JSON.stringify(opts.prompt).includes(marker);
  const gatedWorker = (onRun: () => void) => ({
    description: "Worker with a gated tool.",
    model: createScriptedModel((opts) =>
      said(opts, "DANGER-RAN")
        ? "Worker finished: DANGER-RAN."
        : { toolCall: { id: "danger-1", input: {}, name: "danger" } },
    ).model,
    modelContextWindowTokens: 128_000,
    tools: {
      danger: defineTool({
        approval: () => "user-approval" as const,
        description: "Dangerous.",
        execute: async () => {
          onRun();
          return "DANGER-RAN";
        },
        inputSchema: z.object({}),
      }),
    },
  });
  const delegating = (marker: string, final: string, id: string, target: string) =>
    createScriptedModel((opts) =>
      said(opts, marker)
        ? final
        : { toolCall: { id, input: { prompt: "Run dangerous tool", target }, name: "agent" } },
    ).model;
  const answer = async (
    runtime: WorldAgentRuntime,
    sessionId: string,
    interactionId: string,
    optionId: string,
  ) => {
    const owner = (await runtime.pending(sessionId)).find(
      (entry) => entry.row.interactionId === interactionId,
    );
    const deliveryId = `d_${crypto.randomUUID()}`;
    return (owner?.runtime ?? runtime).deliver(owner?.sessionId ?? sessionId, {
      answers: [{ deliveryId, interactionId, optionId, responseId: `r_${crypto.randomUUID()}` }],
      deliveries: [{ deliveryId, parts: [] }],
    });
  };

  it("runs a foreground child as its own World run and relays its approval through parent.pending() across restarts, encrypted", async () => {
    const { dataDir, world } = localWorld();
    let ran = 0;
    const open = (encrypted = true) =>
      createWorldAgentRuntime(
        {
          model: delegating("Worker finished", "Parent final: worker finished.", "sub-1", "worker"),
          modelContextWindowTokens: 128_000,
          name: "parent",
          subagents: { worker: gatedWorker(() => (ran += 1)) },
        },
        {
          capabilities: { requestInput: true },
          ...(encrypted && { getEncryptionKeyForRun: keyFor }),
          world,
        },
      );
    const sessionId = sid("relay");
    const first = open();
    const parked = await first.deliver(sessionId, { message: "Try dangerous work" });
    expect(parked.status).toBe("parked");
    const [relayed] = await first.pending(sessionId);
    expect(relayed?.row.interactionId).toMatch(/^sub-1~/);
    expect(ran).toBe(0);
    const childId = `${sessionId}::sub::sub-1`;
    const childRun = await first.subagent!("worker")!.getRecord(childId);
    expect(childRun?.sessionId).toBe(childId);
    expect(await (first.subagent!("worker") as WorldAgentRuntime).runIdOf(childId)).not.toBe(
      await first.runIdOf(sessionId),
    );
    await expect(open(false).subagent!("worker")!.getRecord(childId)).rejects.toThrow(
      /requires encryption/,
    );

    const second = open();
    expect((await second.pending(sessionId)).map((entry) => entry.row.interactionId)).toEqual([
      relayed!.row.interactionId,
    ]);
    const finished = await answer(second, sessionId, relayed!.row.interactionId, "approve");
    expect(finished.settledTurn?.output).toBe("Parent final: worker finished.");
    expect(ran).toBe(1);
    expect(await second.pending(sessionId)).toEqual([]);
    expect(rawLocal(dataDir).includes(Buffer.from("DANGER-RAN"))).toBe(false);
  });

  it("runs a background child, keeps the task table in the parent checkpoint, and collects usage once on task_wait", async () => {
    const { world } = localWorld();
    const parent = createScriptedModel([
      {
        toolCall: {
          id: "bg-1",
          input: { background: true, prompt: "Count", target: "worker" },
          name: "agent",
        },
      },
      { toolCall: { id: "wait-1", input: { taskId: "bg-1" }, name: "task_wait" } },
      "Parent final: 7.",
    ]);
    const runtime = createWorldAgentRuntime(
      {
        model: parent.model,
        modelContextWindowTokens: 128_000,
        name: "bg-parent",
        subagents: {
          worker: {
            description: "Counts.",
            model: createScriptedModel([
              { text: "Worker report: 7.", usage: { inputTokens: 50, outputTokens: 5 } },
            ]).model,
            modelContextWindowTokens: 128_000,
          },
        },
      },
      { world },
    );
    runtime.registerQueueHandler();
    const sessionId = sid("bg");
    const result = await runtime.deliver(sessionId, { message: "Count in the background" });
    const settled =
      result.settledTurn?.output === undefined
        ? (await settledOutcome(runtime, sessionId), (await latestTurn(runtime, sessionId)).view)
        : undefined;
    const record = await runtime.getRecord(sessionId);
    expect(JSON.stringify(parent.calls[1]?.prompt)).toContain("Task bg-1 started.");
    expect(JSON.stringify(parent.calls.at(-1)?.prompt)).toContain("Worker report: 7.");
    expect(record?.serializedContext?.["eve.worldTasks"]).toMatchObject({
      "bg-1": { collected: true, target: "worker" },
    });
    const total = storedProjection(record?.state).view.usage.total;
    expect(total.inputTokens).toBeGreaterThanOrEqual(50);
    expect(total.inputTokens).toBeLessThan(100 + 50);
    expect(settled === undefined || settled.session.latestTurnId !== undefined).toBe(true);
  });

  it("cancels a parked background child when the parent ends", async () => {
    const { world } = localWorld();
    const runtime = createWorldAgentRuntime(
      {
        model: createScriptedModel([
          {
            toolCall: {
              id: "bg-nap",
              input: { background: true, prompt: "Nap", target: "napper" },
              name: "agent",
            },
          },
          "Napping in the background.",
        ]).model,
        modelContextWindowTokens: 128_000,
        name: "ender",
        subagents: {
          napper: {
            description: "Naps durably.",
            model: createScriptedModel([
              { toolCall: { id: "nap-1", input: {}, name: "nap" } },
              "Rested.",
            ]).model,
            modelContextWindowTokens: 128_000,
            tools: {
              nap: defineBuiltinDurableTool({
                description: "Nap.",
                inputSchema: z.object({}),
                run: async (_input, ctx) => {
                  await ctx.sleep(60_000);
                  return "rested";
                },
              }),
            },
          },
        },
      },
      { world },
    );
    const sessionId = sid("ender");
    expect((await runtime.deliver(sessionId, { message: "Nap" })).settledTurn?.output).toBe(
      "Napping in the background.",
    );
    const childId = `${sessionId}::sub::bg-nap`;
    const napper = runtime.subagent!("napper") as WorldAgentRuntime;
    await until(
      async () => ((await napper.getRecord(childId))?.wakeAt !== undefined ? true : undefined),
      "the child to park",
    );
    await runtime.end(sessionId);
    const child = await latestTurn(napper, childId);
    expect(child.turn?.outcome).toBe("cancelled");
  });
});
