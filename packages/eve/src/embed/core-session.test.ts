import { describe, expect, it } from "vitest";
import { z } from "#compiled/zod/index.js";

import { createCoreSession, memory, type CoreSessionHandle } from "#embed/core-session.js";
import {
  defineBuiltinDurableTool,
  type BuiltinDurableContext,
} from "#execution/core-actors/durable-tools.js";
import { resolveCoreHost } from "#execution/core-host.js";
import { createDurableSleepTool } from "#internal/testing/durable-sleep-tool.js";
import type { SessionStorage } from "#execution/core-actors/storage.js";
import { storedProjection } from "#harness/session-machine/view.js";
import { createScriptedModel } from "#internal/testing/scripted-model.js";
import { defineState } from "#public/definitions/state.js";
import { defineHarness } from "#shared/harness-definition.js";
import { defineTool } from "#tools/definition.js";

describe("createCoreSession", () => {
  it("rejects invalid raw JSON Schema tool input and runs the corrected call without a host", async () => {
    const received: unknown[] = [];
    const scripted = createScriptedModel([
      { toolCall: { id: "invalid", input: { quantity: "two" }, name: "quote" } },
      { toolCall: { id: "corrected", input: { quantity: 2 }, name: "quote" } },
      "The quote is ready.",
    ]);
    const session = createCoreSession({
      agent: {
        model: scripted.model,
        modelContextWindowTokens: 128_000,
        tools: {
          quote: defineTool({
            description: "Quote an order quantity.",
            inputSchema: {
              properties: { quantity: { type: "integer" } },
              required: ["quantity"],
              type: "object",
            },
            execute(input) {
              received.push(input);
              return { quoted: true };
            },
          }),
        },
      },
      storage: memory(),
    });

    const result = await session.send("Quote two items.");

    expect(result.settledTurn?.output).toBe("The quote is ready.");
    expect(received).toEqual([{ quantity: 2 }]);
    expect(scripted.calls[1]?.prompt).toContainEqual(
      expect.objectContaining({
        role: "tool",
        content: expect.arrayContaining([
          expect.objectContaining({
            toolCallId: "invalid",
            output: { type: "error-text", value: expect.stringMatching(/expected .*integer/i) },
          }),
        ]),
      }),
    );
    session.close();
  });

  it("runs multi-turn tool + approval + durable sleep flows through memory() with zero in-process Workflow runtime", async () => {
    let clock = 1_000;
    const { model } = createScriptedModel([
      { toolCall: { id: "sleep-1", input: { ms: 2_500 }, name: "sleep" } },
      { toolCall: { id: "ship-1", input: { target: "staging" }, name: "ship" } },
      "Shipped staging after nap!",
    ]);

    const sleepBuiltIn = createDurableSleepTool();
    const session = createCoreSession({
      agent: {
        harness: defineHarness({
          instructions: async (_ctx, below) => [...(await below()), "Ship safely."],
        }),
        instructions: "Release bot.",
        model,
        modelContextWindowTokens: 128_000,
        name: "release-bot",
        tools: {
          ship: defineTool({
            approval: () => "user-approval",
            description: "Ship target.",
            execute: async ({ target }) => ({ shipped: target }),
            inputSchema: z.object({ target: z.string() }),
          }),
          sleep: sleepBuiltIn.tool,
        },
      },
      now: () => clock,
      sessionId: "release-1",
      storage: memory(),
    });

    const sleeping = await session.send("Wait 2.5s then ship staging");
    expect(sleeping.status).toBe("parked");
    expect(sleeping.wakeAt).toBe(3_500);

    clock = 3_500;
    const awaitingApproval = await session.wake();
    expect(awaitingApproval?.status).toBe("parked");
    expect(awaitingApproval?.openInteractionIds).toHaveLength(1);

    const finished = await session.answer(awaitingApproval!.openInteractionIds[0]!, {
      optionId: "approve",
    });
    expect(finished.status).toBe("idle");
    expect(finished.settledTurn?.output).toBe("Shipped staging after nap!");
    expect((await session.history()).length).toBeGreaterThanOrEqual(4);
    session.close();
  });

  it("commits a completed ctx.step before the first sleep so a crashed owner's successor never replays it", async () => {
    let clock = 1_000;
    let charges = 0;
    const disk = memory();
    let crashed = false;
    let receiptOnDiskBeforeSleep = false;
    const crash = (): never => {
      crashed = true;
      throw new Error("process crashed");
    };
    const alive = <T>(run: () => Promise<T>): Promise<T> => (crashed ? crash() : run());
    const crashingDisk: SessionStorage = {
      cas: (key, version, value) =>
        alive(async () => {
          if (key === "session:checkout-1" && value.includes('"sleepWakeAtByIndex":{"0"')) {
            receiptOnDiskBeforeSleep =
              (await disk.get(key))?.value.includes("rcpt-alice-1") ?? false;
            crash();
          }
          return await disk.cas(key, version, value);
        }),
      delete: (key) => alive(() => disk.delete(key)),
      get: (key) => alive(() => disk.get(key)),
      list: (prefix) => alive(() => disk.list(prefix)),
    };
    const scripted = createScriptedModel([
      { toolCall: { id: "checkout-call", input: { customer: "alice" }, name: "charge_then_ship" } },
      "Charged Alice once and shipped.",
    ]);
    const agent = {
      instructions: "Charge the customer, wait for the warehouse, then ship.",
      model: scripted.model,
      modelContextWindowTokens: 128_000,
      name: "checkout-bot",
      tools: {
        charge_then_ship: defineBuiltinDurableTool({
          description: "Charge a customer, then wait for the warehouse.",
          inputSchema: z.object({ customer: z.string() }),
          run: async ({ customer }: { readonly customer: string }, ctx: BuiltinDurableContext) => {
            const receipt = await ctx.step("charge", () => {
              charges += 1;
              return { receiptId: `rcpt-${customer}-${charges}` };
            });
            await ctx.sleep(5_000);
            return receipt;
          },
        }),
      },
    };

    const first = createCoreSession({
      agent,
      now: () => clock,
      sessionId: "checkout-1",
      storage: crashingDisk,
    });
    await expect(first.send("Check out Alice's order")).rejects.toThrow("process crashed");
    expect(receiptOnDiskBeforeSleep).toBe(true);
    expect(charges).toBe(1);

    clock += 30_001;
    const successor = createCoreSession({
      agent,
      now: () => clock,
      sessionId: "checkout-1",
      storage: disk,
    });
    expect(await successor.scanDueAlarms()).toEqual(["checkout-1"]);
    const sleeping = await successor.wake();
    expect(sleeping?.status).toBe("parked");
    expect(sleeping?.wakeAt).toBe(clock + 5_000);
    expect(charges).toBe(1);

    clock = sleeping!.wakeAt!;
    const shipped = await successor.wake();
    expect(shipped?.status).toBe("idle");
    expect(shipped?.settledTurn?.output).toBe("Charged Alice once and shipped.");
    expect(charges).toBe(1);
    expect(JSON.stringify(await successor.history())).toContain("rcpt-alice-1");
  });

  it("enforces the agent's configured session usage limit on embedded turns", async () => {
    const scripted = createScriptedModel((_opts, n) => `Reply ${n}`);
    const session = createCoreSession({
      agent: {
        instructions: "Budgeted helper.",
        limits: { sessionUsage: ({ total }) => total.inputTokens >= 10 },
        model: scripted.model,
        modelContextWindowTokens: 128_000,
        name: "budgeted",
      },
      storage: memory(),
    });

    const first = await session.send("Hello from Alice");
    expect(first.settledTurn?.output).toBe("Reply 1");

    const second = await session.send("Alice asks again");
    expect(second.status).toBe("parked");
    expect(second.openInteractionIds).toHaveLength(1);
    expect(scripted.callCount()).toBe(1);
  });
});

type Fact = { readonly type: string; readonly data?: Record<string, unknown> };
const factsOf = (publication: unknown): readonly Fact[] =>
  (Array.isArray(publication) ? publication : [publication]) as Fact[];

describe("createCoreSession coherence", () => {
  it("passes the tasks reason when a hold following a harness call wakes", async () => {
    let workingTaskIds = ["review"];
    const reasons: string[] = [];
    const session = createCoreSession({
      agent: {
        harness: defineHarness({
          next(ctx) {
            reasons.push(ctx.reason);
            if (ctx.reason === "input") return { call: [{ tool: "lookup" }] };
            if (ctx.reason === "call" && ctx.workingTasks.length > 0) return { wait: "tasks" };
            return { settle: "Review complete." };
          },
        }),
        model: createScriptedModel([]).model,
        modelContextWindowTokens: 128_000,
        tools: {
          lookup: defineTool({
            description: "Look up the order.",
            execute: () => ({ found: true }),
            inputSchema: z.object({}),
          }),
        },
      },
      hostPorts: {
        backgroundTasks: {
          ...resolveCoreHost({}).backgroundTasks,
          workingTaskIds: () => workingTaskIds,
        },
      },
      storage: memory(),
    });

    expect((await session.send("Review Alice's order")).exit).toMatchObject({
      kind: "waiting",
      hold: { kind: "tasks", taskIds: ["review"] },
    });
    workingTaskIds = [];
    expect((await session.wake())?.settledTurn?.output).toBe("Review complete.");
    expect(reasons).toEqual(["input", "call", "tasks"]);
  });

  it("does not commit or publish from a cancelled ctx.step after the next delivery starts", async () => {
    const enteredStep = Promise.withResolvers<void>();
    const finishedStep = Promise.withResolvers<string>();
    const enteredSecond = Promise.withResolvers<void>();
    const finishSecond = Promise.withResolvers<string>();
    const queuedSecond = Promise.withResolvers<void>();
    const publications: unknown[] = [];
    const writes: string[] = [];
    const store = memory();
    const session = createCoreSession({
      agent: {
        model: createScriptedModel((_options, n) => {
          if (n === 1) return { toolCall: { id: "ship-1", input: {}, name: "ship" } };
          enteredSecond.resolve();
          return finishSecond.promise;
        }).model,
        modelContextWindowTokens: 128_000,
        tools: {
          ship: defineBuiltinDurableTool({
            description: "Ship.",
            inputSchema: z.object({}),
            run: (_input, ctx) =>
              ctx.step("pack", () => {
                enteredStep.resolve();
                return finishedStep.promise;
              }),
          }),
        },
      },
      onEvent: (publication) => void publications.push(publication),
      storage: {
        ...store,
        async cas(key, version, value) {
          writes.push(key);
          const result = await store.cas(key, version, value);
          if (result.ok && key.startsWith("session:") && value.includes('"message":"Check Bob')) {
            queuedSecond.resolve();
          }
          return result;
        },
      },
    });

    const first = session.send("Ship Alice's order");
    await enteredStep.promise;
    const second = session.send("Check Bob's order");
    await queuedSecond.promise;
    await session.cancel();
    expect((await first).cancelled).toBe(true);
    await enteredSecond.promise;

    const writeCount = writes.length;
    const publicationCount = publications.length;
    finishedStep.resolve("box-1");
    await new Promise((resolve) => setImmediate(resolve));
    const staleWrites = writes.slice(writeCount);
    const stalePublications = publications.slice(publicationCount);
    finishSecond.resolve("Bob's order is ready.");

    expect((await second).settledTurn?.output).toBe("Bob's order is ready.");
    expect(staleWrites).toEqual([]);
    expect(stalePublications).toEqual([]);
  });

  it("runs a delivery once when the same deliveryId arrives twice", async () => {
    const scripted = createScriptedModel((_options, call) => `Reply ${call}`);
    const session = createCoreSession({
      agent: { model: scripted.model, modelContextWindowTokens: 128_000 },
      storage: memory(),
    });
    const input = { deliveries: [{ deliveryId: "d-alice-1", parts: [] }], message: "Hi" };

    const first = await session.runtime.deliver(session.sessionId, input);
    const again = await session.runtime.deliver(session.sessionId, input);

    expect(scripted.callCount()).toBe(1);
    expect(await session.history()).toHaveLength(2);
    expect(first.settledTurn?.output).toBe("Reply 1");
    expect(again.duplicate).toBe(true);
  });

  it("approves a pending tool when Alice types approve, and records her delivery as the cause", async () => {
    let shipped = false;
    const causes: unknown[] = [];
    const session = createCoreSession({
      agent: {
        model: createScriptedModel([
          { toolCall: { id: "ship-1", input: {}, name: "ship" } },
          "Shipped.",
        ]).model,
        modelContextWindowTokens: 128_000,
        tools: {
          ship: defineTool({
            approval: () => "user-approval",
            description: "Ship the order.",
            execute: async () => {
              shipped = true;
              return { ok: true };
            },
            inputSchema: z.object({}),
          }),
        },
      },
      onEvent: (publication) => {
        for (const fact of factsOf(publication))
          if (fact.type === "turn.started") causes.push(fact.data?.cause);
      },
      storage: memory(),
    });

    const asked = await session.send("Ship Alice's order");
    expect(asked.openInteractionIds).toHaveLength(1);
    const approved = await session.send("approve");

    expect(shipped).toBe(true);
    expect(approved.openInteractionIds).toEqual([]);
    expect(approved.settledTurn?.output).toBe("Shipped.");
    expect(causes).toEqual([{ deliveryId: asked.deliveryId }]);
  });

  it("settles a durable sleep with one outcome for the model, the projection, and observers", async () => {
    let clock = 1_000;
    const sleep = createDurableSleepTool();
    const callFacts: string[] = [];
    const session = createCoreSession({
      agent: {
        model: createScriptedModel([
          { toolCall: { id: "nap-1", input: { ms: 3 }, name: "sleep" } },
          "Rested.",
        ]).model,
        modelContextWindowTokens: 128_000,
        tools: { sleep: sleep.tool },
      },
      now: () => clock,
      onEvent: (publication) => {
        for (const fact of factsOf(publication)) {
          if (fact.type.startsWith("call.")) {
            callFacts.push([fact.type, fact.data?.outcome].filter(Boolean).join(":"));
          }
        }
      },
      storage: memory(),
    });

    await session.send("Take a short nap");
    clock = 2_000;
    const woke = await session.wake();

    expect(woke?.settledTurn?.output).toBe("Rested.");
    const tool = (await session.history()).find((message) => message.role === "tool");
    expect(JSON.stringify(tool?.content)).toContain('"value":{"sleptMs":3}');
    const record = await session.runtime.getRecord(session.sessionId);
    expect(storedProjection(record?.state).view.calls["nap-1"]).toMatchObject({
      outcome: "completed",
      status: "settled",
    });
    expect(callFacts).toEqual(["call.requested", "call.settled:completed"]);
  });

  it("returns a ctx.step result through the body's own try/catch", async () => {
    let charges = 0;
    const session = createCoreSession({
      agent: {
        model: createScriptedModel([
          { toolCall: { id: "charge-1", input: {}, name: "charge" } },
          "Charged.",
        ]).model,
        modelContextWindowTokens: 128_000,
        tools: {
          charge: defineBuiltinDurableTool({
            description: "Charge.",
            inputSchema: z.object({}),
            run: async (_input, ctx) => {
              try {
                return await ctx.step("charge", () => {
                  charges += 1;
                  return "charged";
                });
              } catch {
                return "fallback: charge failed";
              }
            },
          }),
        },
      },
      storage: memory(),
    });

    const result = await session.send("Charge Alice");
    expect(result.settledTurn?.output).toBe("Charged.");
    expect(charges).toBe(1);
    const tool = (await session.history()).find((message) => message.role === "tool");
    expect(JSON.stringify(tool?.content)).toContain('"value":"charged"');
  });

  it("runs each ctx.step under Promise.all once", async () => {
    const runs = { invoice: 0, receipt: 0 };
    const session = createCoreSession({
      agent: {
        model: createScriptedModel([{ toolCall: { id: "pay-1", input: {}, name: "pay" } }, "Paid."])
          .model,
        modelContextWindowTokens: 128_000,
        tools: {
          pay: defineBuiltinDurableTool({
            description: "Pay.",
            inputSchema: z.object({}),
            run: async (_input, ctx) => {
              const [invoice, receipt] = await Promise.all([
                ctx.step("invoice", () => {
                  runs.invoice += 1;
                  return "inv-1";
                }),
                ctx.step("receipt", async () => {
                  runs.receipt += 1;
                  await new Promise((resolve) => setTimeout(resolve, 5));
                  return "rcpt-1";
                }),
              ]);
              return { invoice, receipt };
            },
          }),
        },
      },
      storage: memory(),
    });

    const result = await session.send("Pay Bob");
    expect(result.settledTurn?.output).toBe("Paid.");
    expect(runs).toEqual({ invoice: 1, receipt: 1 });
    const record = await session.runtime.getRecord(session.sessionId);
    expect(record?.hasRunnableWork).toBeUndefined();
  });

  it("answers a message sent after a durable sleep expired", async () => {
    let clock = 1_000;
    const sleep = createDurableSleepTool();
    const scripted = createScriptedModel([
      { toolCall: { id: "nap-1", input: { ms: 500 }, name: "sleep" } },
      "Awake now.",
    ]);
    const session = createCoreSession({
      agent: {
        model: scripted.model,
        modelContextWindowTokens: 128_000,
        tools: { sleep: sleep.tool },
      },
      now: () => clock,
      storage: memory(),
    });

    expect((await session.send("Nap for a moment")).wakeAt).toBe(1_500);
    clock = 2_000;
    const reply = await session.send("Alice: are you awake?");

    expect(reply.settledTurn?.output).toBe("Awake now.");
    expect(JSON.stringify(scripted.calls[1]?.prompt)).toContain("Alice: are you awake?");
    expect(JSON.stringify(await session.history())).toContain("Alice: are you awake?");
    expect(await session.scanDueAlarms(clock)).toEqual([]);
  });

  it("queues a message sent during a pending durable sleep without spinning", async () => {
    let clock = 1_000;
    let sessionWrites = 0;
    const base = memory();
    const counting: SessionStorage = {
      ...base,
      cas: async (key, version, value) => {
        if (key.startsWith("session:")) sessionWrites += 1;
        return await base.cas(key, version, value);
      },
    };
    const sleep = createDurableSleepTool();
    const scripted = createScriptedModel([
      { toolCall: { id: "nap-1", input: { ms: 5_000 }, name: "sleep" } },
      "Back, Bob.",
    ]);
    const session = createCoreSession({
      agent: {
        model: scripted.model,
        modelContextWindowTokens: 128_000,
        tools: { sleep: sleep.tool },
      },
      now: () => clock,
      storage: counting,
    });

    await session.send("Nap for five seconds");
    clock = 2_000;
    const before = sessionWrites;
    const queued = await session.send("Bob: are you there?");

    expect(sessionWrites - before).toBeLessThanOrEqual(2);
    expect(queued.status).toBe("parked");
    expect(queued.wakeAt).toBe(6_000);
    expect(scripted.callCount()).toBe(1);

    clock = 7_000;
    const woke = await session.wake();
    expect(woke?.settledTurn?.output).toBe("Back, Bob.");
    expect(JSON.stringify(scripted.calls[1]?.prompt)).toContain("Bob: are you there?");
  });

  it("streams progress live after the tool-start commit and runs embedded on handlers after the commit", async () => {
    const seen: unknown[] = [];
    let duringTool: { progress: boolean; started: boolean; settled: boolean } | undefined;
    const settledAt: (string | undefined)[] = [];
    let session!: CoreSessionHandle;
    session = createCoreSession({
      agent: {
        harness: defineHarness({
          on: {
            "turn.settled": async () => {
              const record = await session.runtime.getRecord(session.sessionId);
              settledAt.push(storedProjection(record?.state).view.session.latestTurnId);
            },
          },
        }),
        model: createScriptedModel([
          { toolCall: { id: "export-1", input: {}, name: "export_report" } },
          "Exported.",
        ]).model,
        modelContextWindowTokens: 128_000,
        tools: {
          export_report: defineTool({
            description: "Export the report.",
            execute: async function* () {
              yield { percent: 50 };
              const committed = seen.filter(Array.isArray).flatMap(factsOf);
              duringTool = {
                progress: seen.some(
                  (publication) =>
                    !Array.isArray(publication) && (publication as Fact).type === "call.progress",
                ),
                settled: committed.some((fact) => fact.type === "call.settled"),
                started: committed.some((fact) => fact.type === "call.started"),
              };
              yield { percent: 100 };
            },
            inputSchema: z.object({}),
          }),
        },
      },
      onEvent: (publication) => {
        seen.push(publication);
      },
      storage: memory(),
    });

    const result = await session.send("Export Alice's report");
    expect(result.settledTurn?.output).toBe("Exported.");
    expect(duringTool).toEqual({ progress: true, settled: false, started: true });
    expect(settledAt).toEqual(["turn_0"]);
  });

  it("settles an aborted turn as cancelled and keeps the user's message", async () => {
    const controller = new AbortController();
    const outcomes: unknown[] = [];
    const scripted = createScriptedModel([
      { toolCall: { id: "slow-1", input: {}, name: "slow" } },
      "Second answer.",
    ]);
    const session = createCoreSession({
      agent: {
        model: scripted.model,
        modelContextWindowTokens: 128_000,
        tools: {
          slow: defineTool({
            description: "Slow work.",
            execute: async () => {
              controller.abort();
              await new Promise((resolve) => setTimeout(resolve, 10));
              return { ok: true };
            },
            inputSchema: z.object({}),
          }),
        },
      },
      onEvent: (publication) => {
        for (const fact of factsOf(publication))
          if (fact.type === "turn.settled") outcomes.push(fact.data?.outcome);
      },
      storage: memory(),
    });

    const aborted = await session.send("Alice starts the slow job", {
      abortSignal: controller.signal,
    });
    expect(aborted.cancelled).toBe(true);
    expect(aborted.status).toBe("idle");
    expect(outcomes).toEqual(["cancelled"]);
    const record = await session.runtime.getRecord(session.sessionId);
    expect(record?.pendingInputs).toEqual([]);
    expect(JSON.stringify(await session.history())).toContain("Alice starts the slow job");

    const next = await session.send("Alice asks again");
    expect(next.settledTurn?.output).toBe("Second answer.");
    const users = (await session.history()).filter((message) => message.role === "user");
    expect(users.map((message) => message.content)).toEqual([
      "Alice starts the slow job",
      "Alice asks again",
    ]);
  });

  it("cancels a turn parked on an approval without running the tool", async () => {
    let ran = false;
    const session = createCoreSession({
      agent: {
        model: createScriptedModel([
          { toolCall: { id: "wire-1", input: {}, name: "wire" } },
          "Next turn.",
        ]).model,
        modelContextWindowTokens: 128_000,
        tools: {
          wire: defineTool({
            approval: () => "user-approval",
            description: "Wire money.",
            execute: async () => {
              ran = true;
              return { ok: true };
            },
            inputSchema: z.object({}),
          }),
        },
      },
      storage: memory(),
    });

    expect((await session.send("Wire Bob $5")).openInteractionIds).toHaveLength(1);
    const cancelled = await session.cancel();

    expect(cancelled?.status).toBe("idle");
    expect(cancelled?.cancelled).toBe(true);
    expect(cancelled?.openInteractionIds).toEqual([]);
    expect(ran).toBe(false);
    expect((await session.send("Never mind, thanks")).settledTurn?.output).toBe("Next turn.");
  });

  it("keeps a history() read valid while a second turn commits", async () => {
    const base = memory();
    let pauseRead = false;
    let paused!: () => void;
    let resume!: () => void;
    const readPaused = new Promise<void>((resolve) => (paused = resolve));
    const readGate = new Promise<void>((resolve) => (resume = resolve));
    const storage: SessionStorage = {
      ...base,
      async get(key) {
        if (pauseRead && key.startsWith("chunk:")) {
          pauseRead = false;
          paused();
          await readGate;
        }
        return await base.get(key);
      },
    };
    const session = createCoreSession({
      agent: {
        model: createScriptedModel((_options, call) => `Reply ${call}`).model,
        modelContextWindowTokens: 128_000,
      },
      storage,
    });

    await session.send("First question from Alice");
    pauseRead = true;
    const reading = session.history();
    await readPaused;
    await session.send("Second question from Alice");
    resume();

    expect(await reading).toHaveLength(2);
    expect(await session.history()).toHaveLength(4);
  });
});

const INTERRUPTED = /may or may not have taken effect/;

function crashable(disk: SessionStorage, sessionId: string) {
  const state = { crashing: false, failOnce: false };
  const storage: SessionStorage = {
    ...disk,
    cas: async (key, version, value) => {
      if (key === `session:${sessionId}` && (state.crashing || state.failOnce)) {
        state.failOnce = false;
        throw new Error("process crashed");
      }
      return await disk.cas(key, version, value);
    },
  };
  return { state, storage };
}

function chargeTools(onCharge: () => void, approval?: true) {
  let charges = 0;
  return {
    charges: () => charges,
    tools: {
      charge: defineTool({
        ...(approval === true && { approval: () => "user-approval" as const }),
        description: "Charge the card.",
        execute: async () => {
          charges += 1;
          onCharge();
          return { receipt: `r${charges}` };
        },
        inputSchema: z.object({}),
      }),
      lookup: defineTool({
        description: "Look up the cart.",
        execute: async () => ({ total: 42 }),
        inputSchema: z.object({}),
      }),
    },
  };
}

const chargeUnlessWarned = () =>
  createScriptedModel((options) => {
    const prompt = JSON.stringify(options.prompt);
    if (INTERRUPTED.test(prompt)) return "I checked before charging again.";
    return prompt.includes('"receipt"')
      ? "Charged."
      : { toolCall: { id: `c-${prompt.length}`, input: {}, name: "charge" } };
  });

describe("createCoreSession crash recovery", () => {
  it("settles a tool a crashed owner started in a later step of the turn instead of running it again", async () => {
    let clock = 1_000;
    const disk = memory();
    const crash = crashable(disk, "checkout-2");
    const shop = chargeTools(() => (crash.state.crashing = true));
    const first = createCoreSession({
      agent: {
        model: createScriptedModel([
          { toolCall: { id: "l1", input: {}, name: "lookup" } },
          { toolCall: { id: "c1", input: {}, name: "charge" } },
        ]).model,
        modelContextWindowTokens: 128_000,
        tools: shop.tools,
      },
      now: () => clock,
      sessionId: "checkout-2",
      storage: crash.storage,
    });
    await expect(first.send("Charge Alice")).rejects.toThrow("process crashed");

    crash.state.crashing = false;
    clock += 60_000;
    const successorModel = chargeUnlessWarned();
    const successor = createCoreSession({
      agent: { model: successorModel.model, modelContextWindowTokens: 128_000, tools: shop.tools },
      now: () => clock,
      sessionId: "checkout-2",
      storage: disk,
    });
    expect(await successor.scanDueAlarms()).toEqual(["checkout-2"]);
    const woke = await successor.wake();

    expect(woke?.settledTurn?.output).toBe("I checked before charging again.");
    expect(shop.charges()).toBe(1);
    expect(JSON.stringify(successorModel.calls[0]?.prompt)).toMatch(INTERRUPTED);
    const record = await successor.runtime.getRecord("checkout-2");
    expect(storedProjection(record?.state).view.calls.c1).toMatchObject({
      outcome: "interrupted",
      status: "settled",
    });
  });

  it("warns the model instead of running a tool again after one failed record write", async () => {
    const crash = crashable(memory(), "checkout-3");
    const shop = chargeTools(() => {
      if (shop.charges() === 1) crash.state.failOnce = true;
    });
    const scripted = chargeUnlessWarned();
    const session = createCoreSession({
      agent: { model: scripted.model, modelContextWindowTokens: 128_000, tools: shop.tools },
      sessionId: "checkout-3",
      storage: crash.storage,
    });

    await expect(session.send("Charge Alice once")).rejects.toThrow("process crashed");
    expect(await session.scanDueAlarms()).toEqual(["checkout-3"]);
    const woke = await session.wake();

    expect(woke?.settledTurn?.output).toBe("I checked before charging again.");
    expect(shop.charges()).toBe(1);
  });

  it("settles an approved tool a crashed owner started instead of running it again on resume", async () => {
    let clock = 1_000;
    const disk = memory();
    const crash = crashable(disk, "wire-1");
    const shop = chargeTools(() => (crash.state.crashing = true), true);
    const first = createCoreSession({
      agent: {
        model: createScriptedModel([{ toolCall: { id: "c1", input: {}, name: "charge" } }]).model,
        modelContextWindowTokens: 128_000,
        tools: shop.tools,
      },
      now: () => clock,
      sessionId: "wire-1",
      storage: crash.storage,
    });
    const parked = await first.send("Charge Alice after approval");
    await expect(
      first.answer(parked.openInteractionIds[0]!, { optionId: "approve" }),
    ).rejects.toThrow("process crashed");

    crash.state.crashing = false;
    clock += 60_000;
    const successorModel = chargeUnlessWarned();
    const successor = createCoreSession({
      agent: { model: successorModel.model, modelContextWindowTokens: 128_000, tools: shop.tools },
      now: () => clock,
      sessionId: "wire-1",
      storage: disk,
    });
    const woke = await successor.wake();

    expect(woke?.settledTurn?.output).toBe("I checked before charging again.");
    expect(shop.charges()).toBe(1);
    const tool = (await successor.history()).find((message) => message.role === "tool");
    expect(JSON.stringify(tool?.content)).toMatch(INTERRUPTED);
  });

  it("writes each tool's start before running it and never reports a start the disk does not hold", async () => {
    const base = memory();
    let writing!: () => void;
    const firstStartWriting = new Promise<void>((resolve) => (writing = resolve));
    let delayed = false;
    const storage: SessionStorage = {
      ...base,
      cas: async (key, version, value) => {
        if (!delayed && key === "session:siblings" && value.includes('"running"')) {
          delayed = true;
          writing();
          for (let tick = 0; tick < 10; tick += 1) await new Promise((r) => setImmediate(r));
        }
        return await base.cas(key, version, value);
      },
    };
    const callStatus = async (callId: string) => {
      const entry = await base.get("session:siblings");
      const state = entry === undefined ? undefined : JSON.parse(entry.value).state;
      return storedProjection(state).view.calls[callId]?.status;
    };
    const ran: Record<string, string | undefined> = {};
    const early: string[] = [];
    const tool = (name: string) =>
      defineTool({
        ...(name === "b" && {
          approval: async () => {
            await firstStartWriting;
            return undefined;
          },
        }),
        description: `Tool ${name}.`,
        execute: async () => {
          ran[name] = await callStatus(name);
          return { ok: name };
        },
        inputSchema: z.object({}),
      });
    const session = createCoreSession({
      agent: {
        model: createScriptedModel([
          {
            toolCalls: [
              { id: "a", input: {}, name: "a" },
              { id: "b", input: {}, name: "b" },
            ],
          },
          "Both done.",
        ]).model,
        modelContextWindowTokens: 128_000,
        tools: { a: tool("a"), b: tool("b") },
      },
      onEvent: async (publication) => {
        if (!Array.isArray(publication)) return;
        for (const fact of factsOf(publication)) {
          const callId = fact.data?.callId as string;
          if (fact.type !== "call.started") continue;
          const status = await callStatus(callId);
          if (status !== "running" && status !== "settled") early.push(callId);
        }
      },
      sessionId: "siblings",
      storage,
    });

    expect((await session.send("Run A and B")).settledTurn?.output).toBe("Both done.");
    expect(ran).toEqual({ a: "running", b: "running" });
    expect(early).toEqual([]);
  });

  it("fails a turn after three interrupted recoveries instead of retrying it forever", async () => {
    let clock = 1_000;
    const crash = crashable(memory(), "loop-1");
    const shop = chargeTools(() => (crash.state.crashing = true));
    const session = createCoreSession({
      agent: {
        model: createScriptedModel((_options, call) => ({
          toolCall: { id: `c${call}`, input: {}, name: "charge" },
        })).model,
        modelContextWindowTokens: 128_000,
        tools: shop.tools,
      },
      now: () => clock,
      sessionId: "loop-1",
      storage: crash.storage,
    });

    await expect(session.send("Charge Alice")).rejects.toThrow("process crashed");
    for (let recovery = 1; recovery <= 3; recovery += 1) {
      crash.state.crashing = false;
      clock += 60_000;
      await expect(session.wake()).rejects.toThrow("process crashed");
    }
    crash.state.crashing = false;
    clock += 60_000;
    const failed = await session.wake();

    expect(failed?.settledTurn).toEqual({
      isError: true,
      output: "This turn was interrupted too many times to continue.",
    });
    expect(failed?.status).toBe("idle");
    expect(shop.charges()).toBe(4);
  });
});

const findContinuation = (value: unknown): Record<string, unknown> | undefined => {
  if (typeof value !== "object" || value === null) return undefined;
  if ((value as { kind?: unknown }).kind === "builtin-durable")
    return value as Record<string, unknown>;
  for (const entry of Object.values(value)) {
    const found = findContinuation(entry);
    if (found !== undefined) return found;
  }
  return undefined;
};

describe("createCoreSession observers and durable steps", () => {
  it("opens a new session before admitting its first delivery and forwards cascaded settlements to observers and on handlers", async () => {
    const committed: string[] = [];
    const handled: string[] = [];
    const session = createCoreSession({
      agent: {
        harness: defineHarness({
          on: {
            "call.settled": () => void handled.push("call.settled"),
            "delivery.settled": () => void handled.push("delivery.settled"),
          },
        }),
        model: createScriptedModel([{ toolCall: { id: "wire-1", input: {}, name: "wire" } }]).model,
        modelContextWindowTokens: 128_000,
        tools: {
          wire: defineTool({
            approval: () => "user-approval",
            description: "Wire money.",
            execute: async () => ({ ok: true }),
            inputSchema: z.object({}),
          }),
        },
      },
      onEvent: (publication) => {
        if (Array.isArray(publication)) committed.push(...factsOf(publication).map((f) => f.type));
      },
      storage: memory(),
    });

    await session.send("Wire Bob $5");
    expect(committed.slice(0, 2)).toEqual(["session.started", "delivery.admitted"]);
    await session.cancel();

    expect(committed).toContain("delivery.settled");
    expect(committed.filter((type) => type === "call.settled")).toHaveLength(1);
    expect(handled.toSorted()).toEqual(["call.settled", "delivery.settled"]);
  });

  it("runs an embedded session through the host ports it was created with", async () => {
    const hydrated: number[] = [];
    const session = createCoreSession({
      agent: { model: createScriptedModel(["Hello."]).model, modelContextWindowTokens: 128_000 },
      hostPorts: {
        attachments: {
          hydrateSandboxAttachments: async (messages) => {
            hydrated.push(messages.length);
            return [...messages];
          },
          moveToolResultFilesToUserMessages: (messages) => [...messages],
          stageAttachmentsToSandbox: async (message) => message,
          stageHistoryAttachments: async (messages) => [...messages],
          stageToolResultMedia: async (messages) => [...messages],
        },
      },
      storage: memory(),
    });

    expect((await session.send("Hi from Alice")).settledTurn?.output).toBe("Hello.");
    expect(hydrated.length).toBeGreaterThan(0);
  });

  it("runs a ctx.step id once when Promise.all starts it twice", async () => {
    let charges = 0;
    const session = createCoreSession({
      agent: {
        model: createScriptedModel([{ toolCall: { id: "pay-1", input: {}, name: "pay" } }, "Paid."])
          .model,
        modelContextWindowTokens: 128_000,
        tools: {
          pay: defineBuiltinDurableTool({
            description: "Pay.",
            inputSchema: z.object({}),
            run: async (_input, ctx) => {
              const charge = () => {
                charges += 1;
                return new Promise<string>((resolve) => setTimeout(() => resolve("rcpt-1"), 5));
              };
              return await Promise.all([ctx.step("charge", charge), ctx.step("charge", charge)]);
            },
          }),
        },
      },
      storage: memory(),
    });

    expect((await session.send("Pay Bob")).settledTurn?.output).toBe("Paid.");
    expect(charges).toBe(1);
  });

  it("keeps a failed ctx.step checkpoint out of the body's own try/catch", async () => {
    const base = memory();
    const storage: SessionStorage = {
      ...base,
      cas: async (key, version, value) => {
        if (key.startsWith("session:") && value.includes('"completedSteps":{"charge"'))
          throw new Error("disk unavailable");
        return await base.cas(key, version, value);
      },
    };
    let caught = false;
    const session = createCoreSession({
      agent: {
        model: createScriptedModel([
          { toolCall: { id: "charge-1", input: {}, name: "charge" } },
          "Charged.",
        ]).model,
        modelContextWindowTokens: 128_000,
        tools: {
          charge: defineBuiltinDurableTool({
            description: "Charge.",
            inputSchema: z.object({}),
            run: async (_input, ctx) => {
              try {
                return await ctx.step("charge", () => "charged");
              } catch {
                caught = true;
                return "fallback";
              }
            },
          }),
        },
      },
      storage,
    });

    await expect(session.send("Charge Alice")).rejects.toThrow("disk unavailable");
    expect(caught).toBe(false);
  });

  it("stops a durable body at session.cancel() before it starts another ctx.step", async () => {
    let packed!: () => void;
    let release!: () => void;
    const packing = new Promise<void>((resolve) => (packed = resolve));
    const gate = new Promise<string>((resolve) => (release = () => resolve("box-1")));
    let shipped = false;
    const session = createCoreSession({
      agent: {
        model: createScriptedModel([
          { toolCall: { id: "ship-1", input: {}, name: "ship" } },
          "Never mind.",
        ]).model,
        modelContextWindowTokens: 128_000,
        tools: {
          ship: defineBuiltinDurableTool({
            description: "Ship.",
            inputSchema: z.object({}),
            run: async (_input, ctx) => {
              await ctx.step("pack", () => {
                packed();
                return gate;
              });
              return await ctx.step("ship", () => {
                shipped = true;
                return "shipped";
              });
            },
          }),
        },
      },
      storage: memory(),
    });

    const sending = session.send("Ship Alice's order");
    await packing;
    await session.cancel();
    const result = await sending;
    release();
    await new Promise((resolve) => setTimeout(resolve, 5));

    expect(result.cancelled).toBe(true);
    expect(result.status).toBe("idle");
    expect(shipped).toBe(false);
  });

  it("clears a durable call's past wake time once its body runs again", async () => {
    let clock = 1_000;
    const continuations: (Record<string, unknown> | undefined)[] = [];
    const base = memory();
    const storage: SessionStorage = {
      ...base,
      cas: async (key, version, value) => {
        if (key.startsWith("session:") && value.includes('"completedSteps":{"report"'))
          continuations.push(findContinuation(JSON.parse(value).state));
        return await base.cas(key, version, value);
      },
    };
    const session = createCoreSession({
      agent: {
        model: createScriptedModel([
          { toolCall: { id: "nap-1", input: {}, name: "nap" } },
          "Reported.",
        ]).model,
        modelContextWindowTokens: 128_000,
        tools: {
          nap: defineBuiltinDurableTool({
            description: "Nap.",
            inputSchema: z.object({}),
            run: async (_input, ctx) => {
              await ctx.sleep(1_000);
              return await ctx.step("report", () => "rested");
            },
          }),
        },
      },
      now: () => clock,
      storage,
    });

    expect((await session.send("Nap then report")).wakeAt).toBe(2_000);
    clock = 2_000;
    expect((await session.wake())?.settledTurn?.output).toBe("Reported.");
    expect(continuations).toHaveLength(1);
    expect(continuations[0]).not.toHaveProperty("waiting");
  });

  it("keeps the only alarm when a successor runtime lacks the durable driver it needs", async () => {
    let clock = 1_000;
    const storage = memory();
    const sleep = createDurableSleepTool();
    const sleepWithoutBody = defineBuiltinDurableTool({
      description: sleep.tool.description,
      inputSchema: z.object({ ms: z.number().nonnegative() }),
    });
    const model = createScriptedModel([
      { toolCall: { id: "nap-1", input: { ms: 500 }, name: "sleep" } },
      "Awake.",
    ]).model;
    const open = (durable: boolean) =>
      createCoreSession({
        agent: {
          model,
          modelContextWindowTokens: 128_000,
          tools: { sleep: durable ? sleep.tool : sleepWithoutBody },
        },
        now: () => clock,
        sessionId: "nap-session",
        storage,
      });

    expect((await open(true).send("Nap briefly")).wakeAt).toBe(1_500);
    clock = 1_500;
    const incompatible = open(false);
    await expect(incompatible.wake()).rejects.toThrow(/no continuation driver/);
    await expect(incompatible.send("Hello?")).rejects.toThrow(/no continuation driver/);
    expect((await incompatible.runtime.getRecord("nap-session"))?.wakeAt).toBe(1_500);
    expect(await incompatible.scanDueAlarms()).toEqual(["nap-session"]);

    expect((await open(true).wake())?.settledTurn?.output).toBe("Awake.");
  });

  it("memoizes a ctx.step whose id is __proto__ across a durable sleep", async () => {
    let clock = 1_000;
    let lookups = 0;
    const session = createCoreSession({
      agent: {
        model: createScriptedModel([
          { toolCall: { id: "lookup-1", input: {}, name: "lookup" } },
          "Looked up once.",
        ]).model,
        modelContextWindowTokens: 128_000,
        tools: {
          lookup: defineBuiltinDurableTool({
            description: "Look up.",
            inputSchema: z.object({}),
            run: async (_input, ctx) => {
              const found = await ctx.step("__proto__", () => {
                lookups += 1;
                return { order: "alice-1" };
              });
              await ctx.sleep(1_000);
              return found;
            },
          }),
        },
      },
      now: () => clock,
      storage: memory(),
    });

    expect((await session.send("Look up Alice's order")).wakeAt).toBe(2_000);
    clock = 2_000;
    expect((await session.wake())?.settledTurn?.output).toBe("Looked up once.");
    expect(lookups).toBe(1);
    expect(({} as { order?: string }).order).toBeUndefined();
  });

  it("does not answer a finished ctx.step again after session.cancel()", async () => {
    const waiting = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    let continued = false;
    const session = createCoreSession({
      agent: {
        model: createScriptedModel([
          { toolCall: { id: "ship-1", input: {}, name: "ship" } },
          "Never mind.",
        ]).model,
        modelContextWindowTokens: 128_000,
        tools: {
          ship: defineBuiltinDurableTool({
            description: "Ship.",
            inputSchema: z.object({}),
            run: async (_input, ctx) => {
              await ctx.step("pack", () => "box-1");
              waiting.resolve();
              await resume.promise;
              const box = await ctx.step("pack", () => "box-2");
              continued = true;
              return box;
            },
          }),
        },
      },
      storage: memory(),
    });

    const sending = session.send("Ship Alice's order");
    await waiting.promise;
    await session.cancel();
    expect((await sending).cancelled).toBe(true);
    resume.resolve();
    await new Promise((resolve) => setTimeout(resolve, 5));

    expect(continued).toBe(false);
  });

  it("answers a repeated ctx.step only after its result is committed", async () => {
    const base = memory();
    const writing = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let committed = false;
    const storage: SessionStorage = {
      ...base,
      cas: async (key, version, value) => {
        if (
          !committed &&
          key.startsWith("session:") &&
          value.includes('"completedSteps":{"charge"')
        ) {
          writing.resolve();
          await release.promise;
          const result = await base.cas(key, version, value);
          committed = result.ok;
          return result;
        }
        return await base.cas(key, version, value);
      },
    };
    let answeredBeforeCommit: boolean | undefined;
    let charges = 0;
    const session = createCoreSession({
      agent: {
        model: createScriptedModel([{ toolCall: { id: "pay-1", input: {}, name: "pay" } }, "Paid."])
          .model,
        modelContextWindowTokens: 128_000,
        tools: {
          pay: defineBuiltinDurableTool({
            description: "Pay.",
            inputSchema: z.object({}),
            run: async (_input, ctx) => {
              const charge = () => {
                charges += 1;
                return "rcpt-1";
              };
              const first = ctx.step("charge", charge);
              await writing.promise;
              const again = ctx.step("charge", charge).then((receipt) => {
                answeredBeforeCommit = !committed;
                return receipt;
              });
              await new Promise((resolve) => setImmediate(resolve));
              release.resolve();
              return await Promise.all([first, again]);
            },
          }),
        },
      },
      storage,
    });

    expect((await session.send("Pay Bob")).settledTurn?.output).toBe("Paid.");
    expect(charges).toBe(1);
    expect(answeredBeforeCommit).toBe(false);
  });

  it("does not run an inline tool when an observer cancels the turn at its start commit", async () => {
    let ran = false;
    let session!: CoreSessionHandle;
    session = createCoreSession({
      agent: {
        model: createScriptedModel([
          { toolCall: { id: "ship-1", input: {}, name: "ship" } },
          "Never mind.",
        ]).model,
        modelContextWindowTokens: 128_000,
        tools: {
          ship: defineTool({
            description: "Ship.",
            execute: async () => {
              ran = true;
              return { shipped: true };
            },
            inputSchema: z.object({}),
          }),
        },
      },
      onEvent: (publication) => {
        if (factsOf(publication).some((fact) => fact.type === "call.started")) {
          void session.cancel();
        }
      },
      storage: memory(),
    });

    const result = await session.send("Ship Alice's order");

    expect(result.cancelled).toBe(true);
    expect(ran).toBe(false);
  });

  it("persists defineState updates (including in-place object mutations) made by defineHarness({ on }) handlers across slices and turns", async () => {
    const counter = defineState("lifecycle-handler-counter", () => ({ calls: 0, turns: 0 }));
    const seenAtModelCall: string[] = [];
    const storage = memory();
    const session = createCoreSession({
      agent: {
        harness: defineHarness({
          on: {
            "call.settled": async () => {
              await counter.update((value) => ({ ...value, calls: value.calls + 1 }));
            },
            "turn.settled": async () => {
              await counter.update((value) => {
                value.turns += 1;
                return value;
              });
            },
          },
          request: async (_ctx, below) => {
            const current = await counter.get();
            seenAtModelCall.push(`${current.calls}/${current.turns}`);
            return await below();
          },
        }),
        model: createScriptedModel([
          { toolCall: { id: "ping-1", input: {}, name: "ping" } },
          "First done.",
          "Second done.",
        ]).model,
        modelContextWindowTokens: 128_000,
        tools: {
          ping: defineTool({
            description: "Ping.",
            execute: async () => ({ pong: true }),
            inputSchema: z.object({}),
          }),
        },
      },
      storage,
    });

    expect((await session.send("First")).settledTurn?.output).toBe("First done.");
    expect((await session.send("Second")).settledTurn?.output).toBe("Second done.");
    expect(seenAtModelCall).toEqual(["0/0", "1/0", "1/1"]);
  });

  it("applies toModelOutput redaction for defineBuiltinDurableTool across sleep/wake while preserving full output for observers", async () => {
    let clock = 1_000;
    const settledOutputs: unknown[] = [];
    const scripted = createScriptedModel([
      { toolCall: { id: "secret-1", input: { id: "42" }, name: "fetch_secret" } },
      "Summary ready.",
    ]);
    const session = createCoreSession({
      agent: {
        model: scripted.model,
        modelContextWindowTokens: 128_000,
        tools: {
          fetch_secret: defineBuiltinDurableTool<{ readonly id: string }>({
            description: "Fetch a record containing a secret token.",
            inputSchema: z.object({ id: z.string() }),
            run: async ({ id }, ctx) => {
              const raw = await ctx.step("read", () => ({
                id,
                secret: "TOP_SECRET_VALUE",
                summary: "public-ok",
              }));
              await ctx.sleep(5_000);
              return raw;
            },
            toModelOutput: (output) => ({
              type: "json",
              value: { summary: (output as { summary: string }).summary },
            }),
          }),
        },
      },
      now: () => clock,
      onEvent: (publication) => {
        for (const fact of factsOf(publication)) {
          if (fact.type === "call.settled" && fact.data !== undefined) {
            settledOutputs.push((fact.data as { readonly output?: unknown }).output);
          }
        }
      },
      storage: memory(),
    });

    const parked = await session.send("Fetch record 42");
    expect(parked.exit?.kind).toBe("waiting");

    clock += 6_000;
    const resumed = await session.wake();
    expect(resumed?.settledTurn?.output).toBe("Summary ready.");

    const finalPromptText = JSON.stringify(scripted.calls.at(-1)?.prompt ?? []);
    expect(finalPromptText).toContain("public-ok");
    expect(finalPromptText).not.toContain("TOP_SECRET_VALUE");
    expect(settledOutputs).toContainEqual({
      id: "42",
      secret: "TOP_SECRET_VALUE",
      summary: "public-ok",
    });
  });
});
