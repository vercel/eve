import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { LanguageModelV3StreamPart } from "@ai-sdk/provider";
import { createWorld as createLocalWorld } from "@workflow/world-local";
import { createWorld as createPostgresWorld } from "@workflow/world-postgres";
import { MockLanguageModelV3 } from "ai/test";
import { afterEach, describe, expect, it } from "vitest";

import type { World } from "#compiled/@workflow/world/index.js";
import { z } from "#compiled/zod/index.js";
import { defineBuiltinDurableTool } from "#hosts/fenced/durable-tools.js";
import { createWorldAgentRuntime } from "#hosts/world/world-subagents.js";
import { storedProjection } from "#harness/session-machine/view.js";
import { migrateWorkflowPostgres, openTestPostgres } from "#testing/pglite-pool.js";
import { createScriptedModel } from "#testing/scripted-model.js";
import {
  cachedLocalWorld,
  createWorldQueueRouter,
  createWorldRuntime,
  type WorldBlobStore,
  type WorldDeliverResult,
  type WorldRuntime,
} from "#public/experimental/world/index.js";
import { defineTool } from "#tools/definition.js";

const PREFIX = "__eve_wkf_workflow_";
const sid = (name: string) => `${name}-${crypto.randomUUID().slice(0, 8)}`;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const sha256 = async (bytes: Uint8Array) =>
  Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", new Uint8Array(bytes))), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function localWorld(): { readonly world: World; readonly dataDir: string } {
  const dataDir = mkdtempSync(join(tmpdir(), "eve-world-runtime-"));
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

function closeAfter(runtime: WorldRuntime): WorldRuntime {
  cleanups.push(() => runtime.close());
  return runtime;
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

async function settled(runtime: WorldRuntime, sessionId: string, agentKey?: string) {
  const session = runtime.session(sessionId, agentKey === undefined ? {} : { agentKey });
  return until(async () => {
    const history = await session.history();
    const last = history.at(-1);
    return last?.role === "assistant" && (await session.pending()).length === 0
      ? history
      : undefined;
  }, `session "${sessionId}" to answer`);
}

const lastText = (history: readonly { readonly role: string; readonly content: unknown }[]) =>
  JSON.stringify(history.at(-1)?.content);

describe("createWorldRuntime detached delivery", () => {
  it("returns at acceptance, finishes the turn in waitUntil, and ignores a caller abort after acceptance", async () => {
    const { world } = localWorld();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const kept: Promise<unknown>[] = [];
    const runtime = closeAfter(
      createWorldRuntime({
        agent: {
          instructions: "Stream.",
          model: gatedTextModel(["Hel", "lo"], gate),
          modelContextWindowTokens: 128_000,
          name: "detached",
        },
        waitUntil: (promise) => kept.push(promise),
        world,
      }),
    );
    const session = runtime.session(sid("detached"));
    const caller = new AbortController();
    const accepted = await session.send("Say hello", {
      abortSignal: caller.signal,
      detached: true,
    });
    expect(accepted.status).toBe("running");
    expect(accepted.queuedOnly).toBe(false);
    expect(accepted.deliveryId).toMatch(/^d_/);
    expect(accepted.settledTurn).toBeUndefined();
    expect(kept).toHaveLength(1);
    caller.abort(new Error("browser tab closed"));
    await sleep(50);
    release();
    const finished = (await kept[0]) as WorldDeliverResult;
    expect(finished.cancelled).toBeUndefined();
    expect(finished.settledTurn?.output).toBe("Hello");
    expect(lastText(await session.history())).toContain("Hello");
  });

  it("rejects a detached send whose caller aborts before acceptance without starting a turn", async () => {
    const { world } = localWorld();
    const runtime = closeAfter(createWorldRuntime({ agent: echo("early"), world }));
    const caller = new AbortController();
    caller.abort(new Error("gone"));
    const session = runtime.session(sid("early"));
    await expect(
      session.send("hi", { abortSignal: caller.signal, detached: true }),
    ).rejects.toThrow("gone");
    expect(await session.history()).toEqual([]);
  });
});

describe("createWorldRuntime queue handling", () => {
  it("serves a real world-local queue wake through handleQueue and hands over at world.getRuntimeDeadline()", async () => {
    const { world } = localWorld();
    let deadline: Date | undefined;
    const timed: World = {
      ...world,
      getRuntimeDeadline: async () => {
        const once = deadline;
        deadline = undefined;
        return once;
      },
    };
    const runtime = closeAfter(
      createWorldRuntime({
        agent: {
          instructions: "Look, then answer.",
          model: createScriptedModel([
            { toolCall: { id: "look-1", input: {}, name: "look" } },
            "Looked.",
          ]).model,
          modelContextWindowTokens: 128_000,
          name: "queued",
          tools: {
            look: defineTool({
              description: "Look.",
              execute: async () => "seen",
              inputSchema: z.object({}),
            }),
          },
        },
        handoverReserveMs: 1_000,
        registerQueueHandler: false,
        runInRequest: false,
        world: timed,
      }),
    );
    const responses: unknown[] = [];
    world.registerHandler!(PREFIX as never, async (request) => {
      const response = await runtime.handleQueue(request);
      responses.push(await response.clone().json());
      return response;
    });
    deadline = new Date(Date.now() + 500);
    const sessionId = sid("queued");
    const queued = await runtime.session(sessionId).send("go");
    expect(queued.queuedOnly).toBe(true);
    const history = await settled(runtime, sessionId);
    expect(lastText(history)).toContain("Looked.");
    expect(responses[0]).toEqual({ timeoutSeconds: 0 });
    expect(responses.length).toBeGreaterThanOrEqual(2);
  });

  it("refuses handleQueue with an actionable error when the World has no createQueueHandler", async () => {
    const { world } = localWorld();
    const { createQueueHandler: _missing, ...bare } = world;
    const runtime = closeAfter(
      createWorldRuntime({
        agent: echo("bare"),
        registerQueueHandler: false,
        world: bare as World,
      }),
    );
    await expect(
      runtime.handleQueue(new Request("http://localhost/flow", { method: "POST" })),
    ).rejects.toThrow(/createQueueHandler\(prefix, handler\).*handleQueueMessage/);
  });
});

describe("createWorldRuntime agent keys", () => {
  const tenantAgent = (agentKey: string | undefined) => ({
    instructions: "Nap, then report.",
    model: createScriptedModel((options, n) =>
      JSON.stringify(options.prompt).includes("rested")
        ? `${agentKey} rested`
        : n === 1
          ? { toolCall: { id: `nap-${agentKey}`, input: {}, name: "nap" } }
          : `${agentKey} reply ${n}`,
    ).model,
    modelContextWindowTokens: 128_000,
    name: `tenant-${agentKey}`,
    tools: {
      nap: defineBuiltinDurableTool({
        description: "Nap briefly.",
        inputSchema: z.object({}),
        run: async (_input, ctx) => {
          await ctx.sleep(1_000);
          return "rested";
        },
      }),
    },
  });

  it("rehydrates resolveAgent on a cold queue wake and refuses a mismatched agentKey", async () => {
    const { world } = localWorld();
    const calls: { sessionId: string; agentKey?: string; existed: boolean }[] = [];
    const open = () =>
      closeAfter(
        createWorldRuntime({
          resolveAgent: (sessionId, meta) => {
            calls.push({ agentKey: meta.agentKey, existed: meta.record !== undefined, sessionId });
            return tenantAgent(meta.agentKey);
          },
          world,
        }),
      );
    const warm = open();
    const sessionId = sid("tenant");
    const parked = await warm.session(sessionId, { agentKey: "alpha" }).send("Nap first");
    expect(parked.status).toBe("parked");
    expect(calls).toEqual([{ agentKey: "alpha", existed: false, sessionId }]);

    const cold = open();
    const history = await until(async () => {
      const read = await cold.session(sessionId, { agentKey: "alpha" }).history();
      return lastText(read).includes("alpha rested") ? read : undefined;
    }, "the alarm wake to finish the turn");
    expect(lastText(history)).toContain("alpha rested");
    expect(calls.at(-1)).toEqual({ agentKey: "alpha", existed: true, sessionId });

    const intruder = cold.session(sessionId, { agentKey: "beta" });
    await expect(intruder.send("Read alpha's notes")).rejects.toThrow(/different agentKey/);
    await expect(intruder.history()).rejects.toThrow(/different agentKey/);
    await expect(intruder.pending()).rejects.toThrow(/different agentKey/);
    const reading = intruder.stream({ follow: false })[Symbol.asyncIterator]();
    await expect(reading.next()).rejects.toThrow(/different agentKey/);
    await expect(cold.session(sessionId).send("No key at all")).rejects.toThrow(
      /different agentKey/,
    );
  }, 30_000);

  it("routes queue wakes between two agents on one route with createWorldQueueRouter", async () => {
    const { world } = localWorld();
    const make = (agentKey: string) =>
      closeAfter(
        createWorldRuntime({
          agent: echo(agentKey),
          agentKey,
          registerQueueHandler: false,
          runInRequest: false,
          world,
        }),
      );
    const alpha = make("alpha");
    const beta = make("beta");
    const router = createWorldQueueRouter({ agents: { alpha, beta } });
    world.registerHandler!(PREFIX as never, router);
    const a = sid("alpha");
    const b = sid("beta");
    await alpha.session(a).send("hi alpha");
    await beta.session(b).send("hi beta");
    expect(lastText(await settled(alpha, a))).toContain("alpha reply 1");
    expect(lastText(await settled(beta, b))).toContain("beta reply 1");
    expect(() => alpha.session(b, { agentKey: "beta" })).toThrow(/different agentKey/);
    expect(() =>
      createWorldQueueRouter({
        agents: {
          alpha,
          gamma: closeAfter(
            createWorldRuntime({
              agent: echo("gamma"),
              queueNamespace: "gamma",
              registerQueueHandler: false,
              world,
            }),
          ),
        },
      }),
    ).toThrow(/one queue prefix.*queueNamespace/);
  });
});

describe("createWorldRuntime hot reload safety", () => {
  it("returns one cached World per data directory and replaces the queue handler instead of adding one", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "eve-world-cached-"));
    let created = 0;
    const create = () => {
      created += 1;
      return createLocalWorld({ dataDir }) as World;
    };
    const world = cachedLocalWorld(dataDir, create);
    cleanups.push(async () => {
      await world.close?.();
      rmSync(dataDir, { force: true, recursive: true });
    });
    expect(cachedLocalWorld(`${dataDir}/./`, create)).toBe(world);
    expect(created).toBe(1);

    const handlers: ((request: Request) => Promise<Response>)[] = [];
    let invocations = 0;
    const naive: World = {
      ...world,
      registerHandler(prefix, handler) {
        handlers.push(handler);
        world.registerHandler!(prefix, async (request) => {
          const responses = await Promise.all(
            handlers.map((each) => {
              invocations += 1;
              return each(request.clone());
            }),
          );
          return responses[0]!;
        });
      },
    };
    closeAfter(createWorldRuntime({ agent: echo("v1"), runInRequest: false, world: naive }));
    const reloaded = closeAfter(
      createWorldRuntime({ agent: echo("v2"), runInRequest: false, world: naive }),
    );
    expect(handlers).toHaveLength(1);
    const sessionId = sid("hmr");
    await reloaded.session(sessionId).send("after reload");
    expect(lastText(await settled(reloaded, sessionId))).toContain("v2 reply 1");
    expect(invocations).toBe(1);
  });
});

describe("createWorldRuntime blob stores", () => {
  it("offloads >256 KB payloads to a custom WorldBlobStore and refuses tampered bytes by sha256", async () => {
    const { world } = localWorld();
    const blobs = new Map<string, Uint8Array>();
    const store: WorldBlobStore = {
      async get(ref) {
        return blobs.get(ref.id)!;
      },
      async put(bytes) {
        const id = `mem-${blobs.size}`;
        blobs.set(id, bytes.slice());
        return { bytes: bytes.byteLength, id, sha256: await sha256(bytes) };
      },
    };
    const secret = `BIG-${crypto.randomUUID().slice(0, 8)}`;
    const big = `${secret}:${"x".repeat(320_000)}`;
    const agent = () => ({
      instructions: "Fetch big things.",
      model: createScriptedModel((options, n) =>
        n === 1
          ? { toolCall: { id: "big-1", input: {}, name: "fetch_big" } }
          : `Got ${JSON.stringify(options.prompt).includes(secret) ? "it" : "nothing"}.`,
      ).model,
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
    const open = () =>
      closeAfter(
        createWorldRuntime({ agent: agent(), blobStore: store, encryption: "off", world }),
      );
    const sessionId = sid("blob");
    const first = await open().session(sessionId).send("Fetch it.");
    expect(first.settledTurn?.output).toBe("Got it.");
    expect(blobs.size).toBeGreaterThan(0);
    const second = await open().session(sessionId).send("Still there?");
    expect(second.settledTurn?.output).toBe("Got it.");
    const run = (await world.runs.list({ resolveData: "none" })).data[0]!;
    expect(
      (await world.streams.list(run.runId)).filter((name) => name.startsWith("eve-blob-")),
    ).toEqual([]);
    for (const bytes of blobs.values()) bytes.set([bytes.at(-1)! ^ 0xff], bytes.length - 1);
    await expect(open().session(sessionId).send("And now?")).rejects.toThrow(
      /does not match its sha256 pointer/,
    );
  }, 60_000);
});

describe("createWorldRuntime encryption and World checks", () => {
  const remember = (secret: string) => ({
    instructions: "Remember.",
    model: createScriptedModel((_options, n) => `Noted ${n}.`).model,
    modelContextWindowTokens: 128_000,
    name: `remember-${secret.length}`,
  });

  const backends: [
    string,
    () => Promise<{ world: World; raw: () => Promise<Buffer>; close: () => Promise<void> }>,
  ][] = [
    [
      "@workflow/world-local (SQLite)",
      async () => {
        const { dataDir, world } = localWorld();
        return { close: async () => undefined, raw: async () => rawLocal(dataDir), world };
      },
    ],
    [
      "@workflow/world-postgres (PGlite)",
      async () => {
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
              const { rows } = await postgres.pool.query(
                `SELECT * FROM "workflow"."${table_name}"`,
              );
              for (const row of rows) {
                for (const value of Object.values(row as Record<string, unknown>)) {
                  parts.push(
                    Buffer.isBuffer(value) ? value : Buffer.from(JSON.stringify(value) ?? ""),
                  );
                }
              }
            }
            return Buffer.concat(parts);
          },
          world,
        };
      },
    ],
  ];

  for (const [name, open] of backends) {
    it(`leaves zero plaintext on ${name} with encryption: { key }, and plaintext with "off"`, async () => {
      const backend = await open();
      cleanups.push(backend.close);
      const audit = async (encryption: "off" | { key: Uint8Array }) => {
        const secret = `RAW-SECRET-${crypto.randomUUID().slice(0, 8)}`;
        const runtime = closeAfter(
          createWorldRuntime({ agent: remember(secret), encryption, world: backend.world }),
        );
        const session = runtime.session(sid("raw"));
        expect((await session.send(`Remember ${secret}`)).settledTurn?.output).toBe("Noted 1.");
        expect(lastText(await session.history())).toContain("Noted 1.");
        return (await backend.raw()).includes(Buffer.from(secret));
      };
      expect(await audit({ key: new Uint8Array(32).fill(7) })).toBe(false);
      expect(await audit("off")).toBe(true);
    }, 60_000);
  }

  it('fails closed under "auto" when the World hands out keys but returns none for a run', async () => {
    const { world } = localWorld();
    const keyless: World = { ...world, getEncryptionKeyForRun: async () => undefined };
    const runtime = closeAfter(createWorldRuntime({ agent: echo("auto"), world: keyless }));
    await expect(runtime.session(sid("auto")).send("hi")).rejects.toThrow(
      /requires encryption.*no key/,
    );
  });

  it("refuses unsupported Worlds and unsatisfiable options at creation with the exact fix", () => {
    const { world } = localWorld();
    expect(() =>
      createWorldRuntime({
        agent: echo("old"),
        world: { ...world, capabilities: { ...world.capabilities, inBandFence: false } },
      }),
    ).toThrow(/inBandFence === true.*@workflow\/world >= 5\.4\.2/);
    expect(() =>
      createWorldRuntime({ agent: echo("old"), world: { ...world, specVersion: 8 } }),
    ).toThrow(/specVersion >= 9.*got 8.*@workflow\/world >= 5\.4\.2/);
    expect(() => createWorldRuntime({ agent: echo("req"), encryption: "required", world })).toThrow(
      /encryption: "required" needs a key/,
    );
    expect(() =>
      createWorldRuntime({ agent: echo("x"), resolveAgent: () => echo("y"), world }),
    ).toThrow(/exactly one of "agent".*"resolveAgent".*both/);
  });
});

describe("World-native subagent deadlines", () => {
  const delegatingParent = (worker: ReturnType<typeof slowWorker>) => ({
    model: createScriptedModel((options) =>
      JSON.stringify(options.prompt).includes("Worker done")
        ? "Parent done."
        : { toolCall: { id: "sub-1", input: { prompt: "Work", target: "worker" }, name: "agent" } },
    ).model,
    modelContextWindowTokens: 128_000,
    name: "parent",
    subagents: { worker },
  });
  const slowWorker = (measure: () => void, ms: number) => ({
    description: "Works.",
    model: createScriptedModel((options) =>
      JSON.stringify(options.prompt).includes("measured")
        ? "Worker done."
        : { toolCall: { id: "measure-1", input: {}, name: "measure" } },
    ).model,
    modelContextWindowTokens: 128_000,
    tools: {
      measure: defineTool({
        description: "Measure.",
        execute: async () => {
          measure();
          await sleep(ms);
          return "measured";
        },
        inputSchema: z.object({}),
      }),
    },
  });

  it("caps a foreground child's cutoff at its parent's maxDuration cutoff", async () => {
    const { world } = localWorld();
    const sessionId = sid("deadline");
    const childId = `${sessionId}::sub::sub-1`;
    const seen: { parent?: number; child?: number } = {};
    const parent: ReturnType<typeof createWorldAgentRuntime> = createWorldAgentRuntime(
      delegatingParent(
        slowWorker(() => {
          seen.parent = parent.driveLimits(sessionId)?.cutoffAt;
          seen.child = (
            parent.subagent!("worker") as ReturnType<typeof createWorldAgentRuntime>
          ).driveLimits(childId)?.cutoffAt;
        }, 0),
      ),
      { handoverReserveMs: 3_000, maxDurationMs: 60_000, world },
    );
    const started = Date.now();
    const result = await parent.deliver(sessionId, { message: "Delegate" });
    expect(result.settledTurn?.output).toBe("Parent done.");
    expect(seen.parent).toBeGreaterThanOrEqual(started + 59_000);
    expect(seen.child).toBe(seen.parent! - 200);
  });

  it("cuts a foreground child off at a tight parent cutoff instead of letting it outlive the parent", async () => {
    const { world } = localWorld();
    const sessionId = sid("tight");
    const childId = `${sessionId}::sub::sub-1`;
    let measured = 0;
    const parent = createWorldAgentRuntime(
      delegatingParent(slowWorker(() => (measured += 1), 2_500)),
      { world },
    );
    const cutoffAt = Date.now() + 800;
    const result = await parent.deliver(sessionId, { message: "Delegate" }, { cutoffAt });
    expect(result.settledTurn).toBeUndefined();
    expect(result.status).toBe("parked");
    expect(Date.now()).toBeLessThan(cutoffAt);
    const worker = parent.subagent!("worker")!;
    const child = await until(async () => {
      const record = await worker.getRecord(childId);
      return record?.ownerId === undefined && record?.hasRunnableWork === true ? record : undefined;
    }, "the child to hand over");
    expect(measured).toBe(1);
    expect((child as { consecutiveCutoffs?: number }).consecutiveCutoffs).toBe(1);
    expect(storedProjection(child.state).view.session.latestTurnId).toBeDefined();
    await sleep(2_000);
  });
});
