import { APICallError } from "ai";
import { describe, expect, it } from "vitest";
import { z } from "#compiled/zod/index.js";

import { Conversation } from "#client/conversation.js";
import type { AuthorizationPort } from "#context/core-host.js";
import { createCoreSession, memory, type CoreSessionHandle } from "#embed/core-session.js";
import {
  defineBuiltinDurableTool,
  type BuiltinDurableContext,
} from "#hosts/fenced/durable-tools.js";
import {
  createTask,
  defaultBackgroundTasksPort,
  readTaskTable,
  writeTaskTable,
} from "#execution/core/background-tasks.js";
import {
  createInitialSessionRecord,
  parseSessionRecord,
  sessionStorageKey,
} from "#hosts/fenced/session-record.js";
import { createDurableSleepTool } from "#testing/workflow-fixtures/durable-sleep-tool.js";
import type { SessionStorage } from "#hosts/fenced/storage.js";
import {
  PendingAuthorizationResultKey,
  requestAuthorization,
  type AuthorizationChallenge,
} from "#harness/authorization.js";
import { storedProjection } from "#harness/session-machine/view.js";
import { consumeAuthorizationCallbacks } from "#runtime/auth-ports.js";
import { createScriptedModel } from "#testing/scripted-model.js";
import { defineState } from "#definitions/authoring/state.js";
import { defineHarness } from "#shared/harness-definition.js";
import type { SessionAuthContext } from "#shared/session-types.js";
import { defineTool } from "#tools/definition.js";

describe("createCoreSession", () => {
  it.each([
    { path: "direct", billing: true, wrapped: false },
    { path: "gateway cause", billing: true, wrapped: true },
    { path: "malformed request", billing: false, wrapped: false },
  ])(
    "preserves the session after a billing 400, not every 400 ($path)",
    async ({ billing, wrapped }) => {
      const message = billing
        ? "Your credit balance is too low to access the Anthropic API. Please go to Plans & Billing to upgrade or purchase credits."
        : "Invalid request: a reference contains 'Your credit balance is too low to access the Anthropic API'.";
      const upstream = new APICallError({
        message: wrapped ? "Bad Request" : message,
        url: "https://provider.example.test/v1/messages",
        requestBodyValues: {},
        statusCode: 400,
        responseBody: JSON.stringify({ error: { type: "invalid_request_error", message } }),
      });
      const error = wrapped
        ? Object.assign(new Error("Bad Request", { cause: upstream }), {
            name: "GatewayInvalidRequestError",
            statusCode: 400,
            type: "invalid_request_error",
          })
        : upstream;
      const scripted = createScriptedModel(["Ready.", { error }, "Back online."]);
      const session = createCoreSession({
        agent: { model: scripted.model, modelContextWindowTokens: 128_000 },
      });
      try {
        expect((await session.send("Start.")).settledTurn?.output).toBe("Ready.");
        const failure = await session.send("Check the report.");
        const callsAfterFailure = scripted.callCount();
        const next = await session.send("Try again.");
        expect(callsAfterFailure).toBe(2);
        if (billing) {
          expect(failure.settledTurn?.isError).toBe(true);
          expect(next.settledTurn?.output).toBe("Back online.");
        } else {
          expect(failure.exit?.kind).toBe("ended");
          expect(next.exit?.kind).toBe("ended");
          expect(scripted.callCount()).toBe(2);
        }
      } finally {
        session.close();
      }
    },
  );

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

  it.each([Number.NaN, Number.NEGATIVE_INFINITY, -1_000_000])(
    "keeps enforcing the session usage limit after the provider reports %s input tokens",
    async (unreadable) => {
      const scripted = createScriptedModel((_opts, n) => ({
        toolCall: { input: { order: `order-${n}` }, name: "lookup" },
        usage: { inputTokens: n === 1 ? unreadable : 1_000 },
      }));
      const session = createCoreSession({
        agent: {
          instructions: "Budgeted helper.",
          limits: { sessionUsage: ({ total }) => total.inputTokens >= 10 },
          model: scripted.model,
          modelContextWindowTokens: 128_000,
          name: "budgeted",
          tools: {
            lookup: defineTool({
              description: "Look up the order.",
              execute: async ({ order }) => ({ order }),
              inputSchema: z.object({ order: z.string() }),
            }),
          },
        },
        storage: memory(),
      });

      const stopped = await session.send("Look up Alice's orders");
      expect(stopped.status).toBe("parked");
      expect(stopped.openInteractionIds).toHaveLength(1);
      expect(scripted.callCount()).toBe(2);
    },
  );
});

type Fact = { readonly type: string; readonly data?: Record<string, unknown> };
const factsOf = (publication: unknown): readonly Fact[] =>
  (Array.isArray(publication) ? publication : [publication]) as Fact[];

describe("createCoreSession coherence", () => {
  it("passes the tasks reason when a hold following a harness call wakes", async () => {
    const store = memory();
    const sessionId = "core-session-task-hold";
    const created = createTask(readTaskTable(undefined), {
      callId: "review-call",
      kind: "tool",
      name: "review",
      resumable: false,
      turnId: "turn_0",
    });
    const initial = writeTaskTable(createInitialSessionRecord(sessionId, 0), created.table);
    await store.cas(sessionStorageKey(sessionId), null, JSON.stringify(initial));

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
      hostPorts: { backgroundTasks: defaultBackgroundTasksPort },
      sessionId,
      storage: store,
    });

    expect((await session.send("Review Alice's order")).exit).toMatchObject({
      kind: "waiting",
      hold: { kind: "tasks", taskIds: [created.taskId] },
    });

    const saved = await store.get(sessionStorageKey(sessionId));
    const record = parseSessionRecord(saved!.value);
    const settled = writeTaskTable(record, {
      tasks: readTaskTable(record.state).tasks.map((task) => ({
        ...task,
        calls: [],
        results: [{ output: "approved", status: "completed" }],
      })),
    });
    await store.cas(sessionStorageKey(sessionId), saved!.version, JSON.stringify(settled));

    expect((await session.wake())?.settledTurn?.output).toBe("Review complete.");
    expect(reasons).toEqual(["input", "call", "tasks"]);
  });

  it("delivers background task results into model context when HostPorts.backgroundTasks is supplied", async () => {
    const store = memory();
    const sessionId = "core-session-task-result";
    const created = createTask(readTaskTable(undefined), {
      callId: "audit-call",
      kind: "tool",
      name: "audit",
      resumable: false,
      turnId: "turn_0",
    });
    const tableWithResult = {
      tasks: created.table.tasks.map((task) => ({
        ...task,
        calls: [],
        results: [{ output: { passed: true }, status: "completed" as const }],
      })),
    };
    const initial = writeTaskTable(createInitialSessionRecord(sessionId, 0), tableWithResult);
    await store.cas(sessionStorageKey(sessionId), null, JSON.stringify(initial));

    const scripted = createScriptedModel(["Audit passed."]);
    const session = createCoreSession({
      agent: {
        model: scripted.model,
        modelContextWindowTokens: 128_000,
      },
      hostPorts: { backgroundTasks: defaultBackgroundTasksPort },
      sessionId,
      storage: store,
    });

    const res = await session.send("What did the audit find?");
    expect(res.settledTurn?.output).toBe("Audit passed.");
    const promptTexts = (scripted.calls[0]?.prompt ?? []).flatMap((msg) =>
      Array.isArray(msg.content)
        ? msg.content.flatMap((part) => (part.type === "text" ? [part.text] : []))
        : typeof msg.content === "string"
          ? [msg.content]
          : [],
    );
    expect(promptTexts).toContain(
      `<task_result id="${created.taskId}" tool="audit" status="completed">{"passed":true}</task_result>`,
    );

    const after = parseSessionRecord((await store.get(sessionStorageKey(sessionId)))!.value);
    expect(readTaskTable(after.state).tasks[0]?.results).toEqual([]);
  });

  it("rejects final reply while background tasks are working on an embedded session", async () => {
    const store = memory();
    const sessionId = "core-session-reject-final-while-working";
    const created = createTask(readTaskTable(undefined), {
      callId: "scan-call",
      kind: "tool",
      name: "scan",
      resumable: false,
      turnId: "turn_0",
    });
    const initial = writeTaskTable(
      {
        ...createInitialSessionRecord(sessionId, 0),
        outputSchema: {
          properties: { ok: { type: "boolean" } },
          required: ["ok"],
          type: "object",
        },
      },
      created.table,
    );
    await store.cas(sessionStorageKey(sessionId), null, JSON.stringify(initial));

    const scripted = createScriptedModel([
      { toolCall: { id: "reply-early", input: { ok: true }, name: "eve__reply" } },
      "Waiting for scan.",
    ]);
    const session = createCoreSession({
      agent: {
        model: scripted.model,
        modelContextWindowTokens: 128_000,
      },
      hostPorts: { backgroundTasks: defaultBackgroundTasksPort },
      sessionId,
      storage: store,
    });

    const first = await session.send("Run the scan and report.");
    expect(first.exit).toMatchObject({
      kind: "waiting",
      hold: { kind: "tasks", taskIds: [created.taskId] },
    });
    const secondPrompt = JSON.stringify(scripted.calls[1]?.prompt ?? []);
    expect(secondPrompt).toContain(created.taskId);
    expect(secondPrompt).toContain(
      "can't give your final reply while tasks you started are working",
    );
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

    expect(sessionWrites - before).toBeLessThanOrEqual(3);
    expect(queued.status).toBe("parked");
    expect(queued.wakeAt).toBe(6_000);
    const parked = JSON.parse((await base.get(`session:${session.sessionId}`))!.value) as {
      pendingLines?: unknown[];
    };
    expect(parked.pendingLines).toBeUndefined();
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
          defaultTools: durable,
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

  it("keeps defineHarness({ on }) handlers strictly read-only: allows defineState.get(), rejects defineState.update() without failing the turn or issuing a second CAS write", async () => {
    const counter = defineState("lifecycle-handler-counter", () => ({ calls: 0, turns: 0 }));
    const seenInOn: string[] = [];
    const caughtErrors: string[] = [];
    const seenAtModelCall: string[] = [];
    const inner = memory();
    let inOn = false;
    let casDuringOrAfterOn = 0;
    const storage: typeof inner = {
      ...inner,
      cas: async (key, expectedVersion, value) => {
        if (inOn && key.startsWith("session:")) casDuringOrAfterOn += 1;
        return inner.cas(key, expectedVersion, value);
      },
    };
    const session = createCoreSession({
      agent: {
        harness: defineHarness({
          on: {
            "call.settled": () => {
              inOn = true;
              const snapshot = counter.get();
              seenInOn.push(`call:${snapshot.calls}/${snapshot.turns}`);
              snapshot.calls = 999;
              try {
                counter.update((value) => ({ ...value, calls: value.calls + 1 }));
              } catch (error) {
                caughtErrors.push(error instanceof Error ? error.message : String(error));
                throw error;
              }
            },
            "turn.settled": () => {
              inOn = true;
              seenInOn.push(`turn:${counter.get().calls}/${counter.get().turns}`);
              counter.update((value) => ({ ...value, turns: value.turns + 1 }));
            },
          },
          request: async (_ctx, below) => {
            inOn = false;
            const current = counter.get();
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
            execute: async () => {
              counter.update((value) => ({ ...value, calls: value.calls + 1 }));
              return { pong: true };
            },
            inputSchema: z.object({}),
          }),
        },
      },
      storage,
    });

    const first = await session.send("First");
    expect(first.settledTurn?.output).toBe("First done.");
    expect(casDuringOrAfterOn).toBe(0);
    inOn = false;
    const second = await session.send("Second");
    expect(second.settledTurn?.output).toBe("Second done.");

    expect(seenAtModelCall).toEqual(["0/0", "1/0", "1/0"]);
    expect(seenInOn).toEqual(["call:1/0", "turn:1/0", "turn:1/0"]);
    expect(caughtErrors).toEqual([
      "defineState() update() is unavailable inside defineHarness({ on }) event handlers. Event handlers are read-only observers; update state inside tools or harness hooks instead.",
    ]);
    expect(casDuringOrAfterOn).toBe(0);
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

describe("createCoreSession unified session surface", () => {
  it("streams live events with follow: true and terminates on signal abort and on end()", async () => {
    const storage = memory();
    const session = createCoreSession({
      agent: {
        instructions: "Helpful assistant.",
        model: createScriptedModel(["Hello Alice.", "Goodbye Alice."]).model,
        modelContextWindowTokens: 128_000,
      },
      sessionId: "live-stream-1",
      storage,
    });

    const abortController = new AbortController();
    const abortedTypes: string[] = [];
    const liveTypes: string[] = [];

    const abortedFollower = (async () => {
      for await (const event of session.stream({ follow: true, signal: abortController.signal })) {
        abortedTypes.push(event.type);
        if (event.type === "turn.settled") abortController.abort();
      }
    })();

    const untilEndFollower = (async () => {
      for await (const event of session.stream({ follow: true })) {
        liveTypes.push(event.type);
      }
    })();

    const first = await session.send("Hi");
    expect(first.settledTurn?.output).toBe("Hello Alice.");
    await abortedFollower;
    expect(abortedTypes).toContain("session.started");
    expect(abortedTypes).toContain("turn.settled");
    expect(abortedTypes).not.toContain("session.ended");

    const second = await session.send("Bye");
    expect(second.settledTurn?.output).toBe("Goodbye Alice.");

    const ended = await session.end("user-done");
    expect(ended.exit?.kind).toBe("ended");
    await untilEndFollower;
    expect(liveTypes).toContain("session.started");
    expect(liveTypes.filter((type) => type === "turn.settled")).toHaveLength(2);
    expect(liveTypes.at(-1)).toBe("session.ended");

    const afterEnd = await session.send("Still there?");
    expect(afterEnd.exit?.kind).toBe("ended");
  });

  it("replays persisted events with follow: false across a fresh session handle without closing shared storage", async () => {
    let storageClosed = false;
    const base = memory();
    const sharedStorage: SessionStorage = {
      ...base,
      close() {
        storageClosed = true;
      },
    };
    const makeAgent = () => ({
      model: createScriptedModel(["Reply 1", "Reply 2"]).model,
      modelContextWindowTokens: 128_000,
    });

    const first = createCoreSession({
      agent: makeAgent(),
      sessionId: "replay-1",
      storage: sharedStorage,
    });
    await first.send("First message");
    await first.end();
    expect(storageClosed).toBe(false);

    const reopened = createCoreSession({
      agent: makeAgent(),
      sessionId: "replay-1",
      storage: sharedStorage,
    });
    const replayed: string[] = [];
    for await (const event of reopened.stream({ follow: false })) {
      replayed.push(event.type);
    }
    expect(replayed).toContain("session.started");
    expect(replayed).toContain("turn.settled");
    expect(replayed.at(-1)).toBe("session.ended");

    const tailOnly: string[] = [];
    for await (const event of reopened.stream({ follow: false, startIndex: -1 })) {
      tailOnly.push(event.type);
    }
    expect(tailOnly).toContain("session.ended");
  });

  it("streams a durable subagent's committed events through agent(childSessionId)", async () => {
    const storage = memory();
    const parentObserved: string[] = [];
    const researcher = createScriptedModel([
      { toolCall: { id: "lookup-1", input: { topic: "weather" }, name: "lookup" } },
      "Sunny 72F.",
    ]);
    const parent = createScriptedModel([
      {
        toolCall: {
          id: "sub-stream-1",
          input: { prompt: "Check weather", target: "researcher" },
          name: "agent",
        },
      },
      "It is sunny and 72F.",
    ]);

    const session = createCoreSession({
      agent: {
        model: parent.model,
        modelContextWindowTokens: 128_000,
        subagents: {
          researcher: {
            description: "Checks facts.",
            model: researcher.model,
            modelContextWindowTokens: 128_000,
            tools: {
              lookup: defineTool({
                description: "Lookup.",
                execute: async ({ topic }) => ({ topic, value: "72F" }),
                inputSchema: z.object({ topic: z.string() }),
              }),
            },
          },
        },
      },
      onEvent: (publication) => {
        for (const fact of factsOf(publication)) parentObserved.push(fact.type);
      },
      sessionId: "parent-stream-1",
      storage,
    });

    const result = await session.send("What is the weather?");
    expect(result.settledTurn?.output).toBe("It is sunny and 72F.");

    const childId = "parent-stream-1::sub::sub-stream-1";
    const childReader = session.agent(childId);
    expect(childReader.id).toBe(childId);

    const childEvents: string[] = [];
    for await (const event of childReader.stream({ follow: false })) {
      childEvents.push(event.type);
    }
    expect(childEvents).toContain("session.started");
    expect(childEvents).toContain("call.requested");
    expect(childEvents).toContain("call.settled");
    expect(childEvents).toContain("turn.settled");
    expect(parentObserved.filter((type) => type === "session.started")).toHaveLength(1);
  });

  it("reports open approval interactions from pending() and clears them after answer()", async () => {
    const session = createCoreSession({
      agent: {
        model: createScriptedModel([
          { toolCall: { id: "deploy-1", input: { env: "prod" }, name: "deploy" } },
          "Deployed to prod.",
        ]).model,
        modelContextWindowTokens: 128_000,
        tools: {
          deploy: defineTool({
            approval: () => "user-approval",
            description: "Deploy environment.",
            execute: async ({ env }) => ({ deployed: env }),
            inputSchema: z.object({ env: z.string() }),
          }),
        },
      },
      storage: memory(),
    });

    expect(await session.pending()).toEqual([]);

    const parked = await session.send("Deploy prod");
    expect(parked.status).toBe("parked");

    const open = await session.pending();
    expect(open).toHaveLength(1);
    expect(open[0]?.status).toBe("open");
    expect(open[0]?.request.kind).toBe("approval");
    expect(open[0]?.interactionId).toBe(parked.openInteractionIds[0]);

    const finished = await session.answer(open[0]!.interactionId, { optionId: "approve" });
    expect(finished.status).toBe("idle");
    expect(finished.settledTurn?.output).toBe("Deployed to prod.");
    expect(await session.pending()).toEqual([]);
  });

  it("compacts history on demand with compact() and resets it cleanly with clear()", async () => {
    const scripted = createScriptedModel((opts, n) => {
      const serialized = JSON.stringify(opts.prompt);
      if (n === 1) return "Noted secret code ALPHA-1.";
      if (n === 2) return "Also noted BETA-2.";
      if (n === 3) return "Summary: Alice shared ALPHA-1 and BETA-2.";
      if (n === 4) {
        return serialized.includes("Summary: Alice shared ALPHA-1 and BETA-2.")
          ? "Compacted context present."
          : "Missing summary.";
      }
      return serialized.includes("BETA-2") || serialized.includes("Summary:")
        ? "Leaked old history."
        : "Fresh after clear.";
    });

    const session = createCoreSession({
      agent: {
        model: scripted.model,
        modelContextWindowTokens: 128_000,
      },
      storage: memory(),
    });

    await session.send("Remember ALPHA-1.");
    await session.send("Remember BETA-2.");
    expect(await session.history()).toHaveLength(4);

    const compacted = await session.compact();
    expect(compacted.status).toBe("idle");
    const afterCompactHistory = await session.history();
    expect(JSON.stringify(afterCompactHistory)).toContain(
      "Summary: Alice shared ALPHA-1 and BETA-2.",
    );

    const afterCompactTurn = await session.send("What do you have?");
    expect(afterCompactTurn.settledTurn?.output).toBe("Compacted context present.");

    const cleared = await session.clear();
    expect(cleared.status).toBe("idle");
    expect(await session.history()).toEqual([]);

    const afterClearTurn = await session.send("What do you remember?");
    expect(afterClearTurn.settledTurn?.output).toBe("Fresh after clear.");

    const contextOutcomes: string[] = [];
    for await (const event of session.stream({ follow: false })) {
      if (event.type === "context.settled") {
        contextOutcomes.push(`${event.data.kind}:${event.data.outcome}`);
      }
    }
    expect(contextOutcomes).toEqual(["compaction:completed", "clear:completed"]);
  });

  it("cancels an in-flight turn and closes live followers when end() is called mid-turn", async () => {
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<string>();
    const session = createCoreSession({
      agent: {
        model: createScriptedModel(() => {
          entered.resolve();
          return release.promise;
        }).model,
        modelContextWindowTokens: 128_000,
      },
      storage: memory(),
    });

    const types: string[] = [];
    const following = (async () => {
      for await (const event of session.stream({ follow: true })) types.push(event.type);
    })();

    const inFlight = session.send("Start slow task");
    await entered.promise;

    const ended = await session.end("shutdown");
    release.resolve("too late");
    await inFlight;
    await following;

    expect(ended.exit?.kind).toBe("ended");
    expect(types.at(-1)).toBe("session.ended");
    const record = await session.runtime.getRecord(session.sessionId);
    expect(storedProjection(record?.state).view.session.status).toBe("ended");
    expect(storedProjection(record?.state).view.session.cause).toEqual({ policy: "shutdown" });
  });

  it("completes end() when called from onEvent on turn.settled after lease release", async () => {
    let endPromise: ReturnType<ReturnType<typeof createCoreSession>["end"]> | undefined;
    const session = createCoreSession({
      agent: {
        model: createScriptedModel(["Done."]).model,
        modelContextWindowTokens: 128_000,
      },
      onEvent: (publication) => {
        if (endPromise === undefined && JSON.stringify(publication).includes("turn.settled")) {
          endPromise = session.end("done");
        }
      },
      storage: memory(),
    });

    const turn = await session.send("Hi");
    expect(turn.settledTurn?.output).toBe("Done.");
    expect(endPromise).toBeDefined();
    const ended = await endPromise!;
    expect(ended.exit?.kind).toBe("ended");
  });

  it("does not close the durable line stream when another handle's end() fails to acquire the lease", async () => {
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<string>();
    const sharedStorage = memory();
    const agent = {
      model: createScriptedModel(() => {
        entered.resolve();
        return release.promise;
      }).model,
      modelContextWindowTokens: 128_000,
    };
    const handleA = createCoreSession({ agent, sessionId: "shared-end-1", storage: sharedStorage });
    const handleB = createCoreSession({ agent, sessionId: "shared-end-1", storage: sharedStorage });

    const inFlight = handleA.send("Run");
    await entered.promise;

    const failedEnd = await handleB.end("stop");
    expect(failedEnd.status).toBe("running");
    expect(failedEnd.exit).toBeUndefined();

    release.resolve("Finished.");
    const settled = await inFlight;
    expect(settled.settledTurn?.output).toBe("Finished.");

    const reader = createCoreSession({ agent, sessionId: "shared-end-1", storage: sharedStorage });
    const replayed: string[] = [];
    for await (const event of reader.stream({ follow: false })) replayed.push(event.type);
    expect(replayed).toContain("turn.settled");
    expect(replayed).not.toContain("session.ended");
  });

  it("preserves wake alarms when compact() runs on a timer-parked turn", async () => {
    let clock = 1_000;
    const storage = memory();
    const session = createCoreSession({
      agent: {
        model: createScriptedModel([
          { toolCall: { id: "sleep-compact-1", input: {}, name: "nap" } },
          "Woke after compact.",
        ]).model,
        modelContextWindowTokens: 128_000,
        tools: {
          nap: defineBuiltinDurableTool({
            description: "Sleep before replying.",
            inputSchema: z.object({}),
            run: async (_input, ctx) => {
              await ctx.sleep(5_000);
              return { awake: true };
            },
          }),
        },
      },
      now: () => clock,
      sessionId: "compact-parked-1",
      storage,
    });

    const parked = await session.send("Nap then reply");
    expect(parked.status).toBe("parked");
    expect(parked.wakeAt).toBe(6_000);

    const compacted = await session.compact();
    expect(compacted.status).toBe("parked");
    expect(compacted.wakeAt).toBe(6_000);

    clock = 6_000;
    const woken = await session.wake();
    expect(woken?.settledTurn?.output).toBe("Woke after compact.");
  });

  it("refuses model-backed compact() after limits.sessionUsage is reached", async () => {
    const scripted = createScriptedModel([
      { text: "First reply.", usage: { inputTokens: 80, outputTokens: 40 } },
      "Should never summarize over budget.",
    ]);
    const session = createCoreSession({
      agent: {
        limits: { sessionUsage: ({ total }) => total.inputTokens + total.outputTokens >= 100 },
        model: scripted.model,
        modelContextWindowTokens: 128_000,
      },
      sessionId: "compact-over-budget-1",
      storage: memory(),
    });

    expect((await session.send("Spend the budget")).settledTurn?.output).toBe("First reply.");
    expect(scripted.callCount()).toBe(1);

    await session.compact();
    await session.compact();
    expect(scripted.callCount()).toBe(1);
  });

  it("runs observers and on handlers for a committed batch whose line drain fails, and a reader recovers the lines", async () => {
    const base = memory();
    let failLine = true;
    const storage: SessionStorage = {
      ...base,
      cas: async (key, version, value) => {
        if (failLine && key.startsWith("lines:")) {
          failLine = false;
          throw new Error("line storage offline");
        }
        return await base.cas(key, version, value);
      },
    };
    const observed: string[] = [];
    const handled: string[] = [];
    const session = createCoreSession({
      agent: {
        harness: defineHarness({
          on: { "turn.started": () => void handled.push("turn.started") },
        }),
        model: createScriptedModel(["Hi Alice."]).model,
        modelContextWindowTokens: 128_000,
      },
      onEvent: (publication) => {
        for (const fact of factsOf(publication)) observed.push(fact.type);
      },
      sessionId: "drain-fails",
      storage,
    });

    expect((await session.send("Hello")).settledTurn?.output).toBe("Hi Alice.");
    expect(failLine).toBe(false);
    expect(observed).toEqual(expect.arrayContaining(["turn.started", "turn.settled"]));
    expect(handled).toEqual(["turn.started"]);
    const replayed: string[] = [];
    for await (const event of session.stream({ follow: false })) replayed.push(event.type);
    expect(replayed).toEqual(expect.arrayContaining(["turn.started", "turn.settled"]));
  });

  it("streams content.delta live to followers before send() resolves, stores only committed lines, and resumes pre-upgrade line sequences", async () => {
    const base = memory();
    let readCasWrites = 0;
    let reading = false;
    const storage: SessionStorage = {
      ...base,
      cas: async (key, version, value) => {
        if (reading) readCasWrites += 1;
        return await base.cas(key, version, value);
      },
    };
    const agent = {
      model: createScriptedModel(["Hello stream!", "Second turn!"]).model,
      modelContextWindowTokens: 128_000,
    };
    const session = createCoreSession({ agent, sessionId: "outbox-edge-1", storage });

    const live: { readonly sent: boolean; readonly type: string }[] = [];
    let sent = false;
    const following = (async () => {
      for await (const event of session.stream({ follow: true })) {
        live.push({ sent, type: event.type });
        if (event.type === "turn.settled") return;
      }
    })();
    await new Promise((resolve) => setTimeout(resolve, 0));
    const first = await session.send("First");
    sent = true;
    await following;
    expect(first.status).toBe("idle");
    expect(live.find(({ type }) => type === "content.delta")?.sent).toBe(false);
    expect(live.at(-1)?.type).toBe("turn.settled");
    const idleRecord = JSON.parse((await base.get("session:outbox-edge-1"))!.value) as {
      nextLineSeq?: number;
      pendingLines?: unknown[];
    };
    expect(idleRecord.pendingLines).toBeUndefined();
    expect(idleRecord.nextLineSeq).toBe((await base.list("lines:outbox-edge-1/c/")).length);

    reading = true;
    const firstStream: string[] = [];
    for await (const event of session.stream({ follow: false })) firstStream.push(event.type);
    reading = false;
    expect(firstStream).not.toContain("content.delta");
    expect(firstStream).toContain("content.completed");
    expect(firstStream).toContain("turn.settled");
    expect(readCasWrites).toBe(0);

    const legacyEntry = (await base.get("session:outbox-edge-1"))!;
    const legacy = JSON.parse(legacyEntry.value) as Record<string, unknown>;
    delete legacy.nextLineSeq;
    delete legacy.pendingLines;
    await base.cas("session:outbox-edge-1", legacyEntry.version, JSON.stringify(legacy));

    const resumed = createCoreSession({ agent, sessionId: "outbox-edge-1", storage });
    const second = await resumed.send("Second");
    expect(second.settledTurn?.output).toBe("Second turn!");
    const fullStream: string[] = [];
    for await (const event of resumed.stream({ follow: false })) fullStream.push(event.type);
    expect(fullStream.filter((type) => type === "turn.settled")).toHaveLength(2);
    expect(fullStream).not.toContain("content.delta");
  });

  it("lets a Conversation accept every live content.delta and show the preview before send() resolves", async () => {
    const session = createCoreSession({
      agent: {
        model: createScriptedModel([
          { toolCall: { id: "look-1", input: {}, name: "look" } },
          "Hello stream!",
        ]).model,
        modelContextWindowTokens: 128_000,
        tools: {
          look: defineTool({
            description: "Look around.",
            execute: async () => ({ seen: true }),
            inputSchema: z.object({}),
          }),
        },
      },
      sessionId: "live-conversation",
    });
    const conversation = new Conversation();
    const observed: { readonly accepted: boolean; readonly type: string }[] = [];
    const previews: { readonly sent: boolean; readonly text: string }[] = [];
    let sent = false;
    const following = (async () => {
      for await (const event of session.stream({ follow: true })) {
        observed.push({ accepted: conversation.observe(event), type: event.type });
        for (const part of conversation.state.messages.at(-1)?.parts ?? []) {
          if (part.type === "text" && part.state === "streaming") {
            previews.push({ sent, text: part.text });
          }
        }
        if (event.type === "turn.settled") return;
      }
    })();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect((await session.send("Hi")).status).toBe("idle");
    sent = true;
    await following;

    expect(observed.filter(({ type }) => type === "content.delta")).toHaveLength(1);
    expect(observed.filter(({ accepted }) => !accepted)).toEqual([]);
    expect(previews[0]).toEqual({ sent: false, text: "Hello stream!" });
  });

  it("enforces CoreAgentInput.approval below extends: false and inherits strictest approval into subagents", async () => {
    const executed: string[] = [];
    const parentModel = createScriptedModel([
      { toolCall: { id: "extra-1", input: {}, name: "extra_tool" } },
      {
        toolCall: {
          id: "sub-1",
          input: { prompt: "Run worker tools.", target: "worker" },
          name: "agent",
        },
      },
      "All checks finished.",
    ]);
    const workerModel = createScriptedModel([
      { toolCall: { id: "blk-1", input: {}, name: "blocked_tool" } },
      { toolCall: { id: "ok-1", input: {}, name: "child_tool" } },
      "Worker finished.",
    ]);

    const session = createCoreSession({
      agent: {
        approval: ({ toolName }) => (toolName === "agent" ? "approved" : "user-approval"),
        defaultTools: false,
        harness: defineHarness({
          extends: false,
          provideTools: {
            extra_tool: defineTool({
              description: "Harness-provided tool.",
              execute: async () => {
                executed.push("extra_tool");
                return { ok: true };
              },
              inputSchema: z.object({}),
            }),
          },
        }),
        model: parentModel.model,
        modelContextWindowTokens: 128_000,
        subagents: {
          worker: {
            approval: ({ toolName }) => (toolName === "blocked_tool" ? "denied" : "approved"),
            defaultTools: false,
            description: "Worker subagent.",
            model: workerModel.model,
            modelContextWindowTokens: 128_000,
            tools: {
              blocked_tool: defineTool({
                description: "Denied by child policy.",
                execute: async () => {
                  executed.push("blocked_tool");
                  return { ok: true };
                },
                inputSchema: z.object({}),
              }),
              child_tool: defineTool({
                description: "Approved by child, still gated by parent.",
                execute: async () => {
                  executed.push("child_tool");
                  return { ok: true };
                },
                inputSchema: z.object({}),
              }),
            },
          },
        },
      },
      sessionId: "core-approval-inheritance",
      storage: memory(),
    });

    const firstPark = await session.send("Run both.");
    expect(firstPark.status).toBe("parked");
    expect(executed).toEqual([]);
    const parentPending = await session.pending();
    expect(parentPending).toHaveLength(1);

    const secondPark = await session.answer(parentPending[0]!.interactionId, {
      optionId: "approve",
    });
    expect(secondPark.status).toBe("parked");
    expect(executed).toEqual(["extra_tool"]);
    const childPending = await session.pending();
    expect(childPending).toHaveLength(1);
    expect(childPending[0]?.origin?.call?.name).toBe("child_tool");

    const done = await session.answer(childPending[0]!.interactionId, { optionId: "approve" });
    expect(done.status).toBe("idle");
    expect(done.settledTurn?.output).toBe("All checks finished.");
    expect(executed).toEqual(["extra_tool", "child_tool"]);
    session.close();
  });

  it("forwards auth and principalPolicy on send/answer and enforces responder authorization", async () => {
    const user = (id: string): SessionAuthContext => ({
      attributes: {},
      authenticator: "test",
      issuer: "test",
      principalId: id,
      principalType: "user",
    });
    const alice = user("alice");
    const bob = user("bob");
    const approver = user("approver");
    const observed: {
      readonly caller: string | null;
      readonly steeredBy?: readonly string[];
    }[] = [];
    let markHoldStarted!: () => void;
    const holdStarted = new Promise<void>((resolve) => {
      markHoldStarted = resolve;
    });
    let releaseHold!: () => void;
    const hold = new Promise<void>((resolve) => {
      releaseHold = resolve;
    });

    const scripted = createScriptedModel([
      { toolCall: { id: "gate-1", input: {}, name: "guarded" } },
      "Approved for Alice.",
      { toolCall: { id: "hold-1", input: {}, name: "hold_open" } },
      { toolCall: { id: "probe-1", input: {}, name: "probe_auth" } },
      "Steered turn done.",
    ]);
    const session = createCoreSession({
      agent: {
        defaultTools: false,
        model: scripted.model,
        modelContextWindowTokens: 128_000,
        tools: {
          guarded: defineTool({
            approval: {
              request: () => "user-approval",
              response: ({ response }) =>
                response.principal.principalId === "approver"
                  ? { status: "allowed" }
                  : { reason: "Only approver may approve.", status: "rejected" },
            },
            description: "Guarded tool.",
            execute: async (_input, ctx) => {
              observed.push({ caller: ctx.session.auth.current?.principalId ?? null });
              return { ok: true };
            },
            inputSchema: z.object({}),
          }),
          hold_open: defineTool({
            description: "Hold the turn open.",
            execute: async () => {
              markHoldStarted();
              await hold;
              return { released: true };
            },
            inputSchema: z.object({}),
          }),
          probe_auth: defineTool({
            description: "Record caller and steeredBy.",
            execute: async (_input, ctx) => {
              observed.push({
                caller: ctx.session.auth.current?.principalId ?? null,
                steeredBy: ctx.session.auth.steeredBy?.map((p) => p.principalId),
              });
              return { ok: true };
            },
            inputSchema: z.object({}),
          }),
        },
      },
      sessionId: "core-auth-principal",
      storage: memory(),
    });

    const parked = await session.send("Run guarded.", { auth: alice });
    expect(parked.status).toBe("parked");
    const [req] = await session.pending();
    expect(req).toBeDefined();

    const rejected = await session.answer(
      req!.interactionId,
      { optionId: "approve" },
      { auth: bob },
    );
    expect(rejected.status).toBe("parked");
    expect(observed).toEqual([]);
    expect(await session.pending()).toHaveLength(1);

    const allowed = await session.answer(
      req!.interactionId,
      { optionId: "approve" },
      { auth: approver },
    );
    expect(allowed.status).toBe("idle");
    expect(allowed.settledTurn?.output).toBe("Approved for Alice.");
    expect(observed).toEqual([{ caller: "alice" }]);

    const inFlight = session.send("Hold open.", { auth: alice });
    await holdStarted;
    const bobSteer = session.send("Bob steers.", {
      auth: bob,
      principalPolicy: "retain",
      turnPolicy: "steer",
    });
    while (
      ((await session.runtime.getRecord(session.sessionId))?.pendingInputs.length ?? 0) === 0
    ) {
      await Promise.resolve();
    }
    releaseHold();
    const [firstResult, steerResult] = await Promise.all([inFlight, bobSteer]);
    expect(firstResult.status).toBe("idle");
    expect(steerResult.status).toBe("idle");
    expect(observed.at(-1)).toEqual({ caller: "alice", steeredBy: ["bob"] });
    session.close();
  });

  it("drives tool OAuth sign-in and completeAuthorization through AuthorizationPort without StepLifecyclePort", async () => {
    let storedToken: string | undefined;
    let cleanupCount = 0;
    const challenge: AuthorizationChallenge = {
      attemptId: "att-1",
      challenge: { displayName: "Probe Auth", url: "https://auth.example/start" },
      hookUrl: "https://app.example/eve/v1/connections/callback/probe-oauth/att-1/tok",
      name: "probe-oauth",
      principal: { id: "alice", type: "user" },
    };
    const needSignIn = new Error("SIGN_IN_REQUIRED");
    const authorization: AuthorizationPort = {
      buildApprovalResponseAuth: () => ({
        getToken: () => Promise.reject(new Error("unused")),
        requireAuth: () => {
          throw new Error("unused");
        },
      }),
      consumeCallbacks(step) {
        const result = consumeAuthorizationCallbacks(step);
        const pending = step.ctx.get(PendingAuthorizationResultKey);
        const code = pending?.[0]?.callback.params.code;
        if (typeof code === "string") storedToken = code;
        return {
          ...result,
          cleanup: () => {
            cleanupCount += 1;
            result.cleanup?.();
          },
        };
      },
      createToolAuth: () => ({
        getToken: async () => {
          if (storedToken === undefined) throw needSignIn;
          return { token: storedToken };
        },
        requireAuth: () => {
          throw needSignIn;
        },
        run: (execute) =>
          Promise.resolve()
            .then(execute)
            .catch((error) => {
              if (error === needSignIn) return requestAuthorization([challenge]);
              throw error;
            }),
      }),
      handleAuthorizationError: async (error) => {
        if (error === needSignIn) return requestAuthorization([challenge]);
        throw error;
      },
      settleEndingSignIns: async () => undefined,
      stepSignInWaiter: () => undefined,
    };

    const scripted = createScriptedModel([
      { toolCall: { id: "probe-1", input: {}, name: "auth_probe" } },
      "Authorized!",
    ]);
    let observedToken: string | undefined;
    const session = createCoreSession({
      agent: {
        defaultTools: false,
        model: scripted.model,
        modelContextWindowTokens: 128_000,
        tools: {
          auth_probe: defineTool({
            description: "Fetch token via AuthorizationPort.",
            execute: async (_input, ctx) => {
              const token = await ctx.getToken({
                getToken: async () => ({ token: "unused" }),
                principalType: "user",
              });
              observedToken = token.token;
              return { token: token.token };
            },
            inputSchema: z.object({}),
          }),
        },
      },
      hostPorts: { authorization },
      sessionId: "core-oauth-port",
      storage: memory(),
    });

    const parked = await session.send("Run auth probe.");
    expect(parked.status).toBe("parked");
    const pending = await session.pending();
    expect(pending).toHaveLength(1);
    expect(pending[0]?.request.kind).toBe("sign-in");
    expect(pending[0]?.request.signIn?.url).toBe("https://auth.example/start");

    const resumed = await session.completeAuthorization([
      {
        attemptId: "att-1",
        callback: { method: "GET", params: { code: "tok-from-callback" } },
        connectionName: "probe-oauth",
      },
    ]);
    expect(resumed.status).toBe("idle");
    expect(resumed.settledTurn?.output).toBe("Authorized!");
    expect(observedToken).toBe("tok-from-callback");
    expect(await session.pending()).toEqual([]);
    expect(cleanupCount).toBeGreaterThanOrEqual(2);
    session.close();
  });

  it("relays subagent tool OAuth sign-in interactions and routes completeAuthorization to the owning child", async () => {
    let storedToken: string | undefined;
    const challenge: AuthorizationChallenge = {
      attemptId: "att-sub-1",
      challenge: { displayName: "Worker Auth", url: "https://auth.example/worker" },
      hookUrl: "https://app.example/eve/v1/connections/callback/worker-oauth/att-sub-1/tok",
      name: "worker-oauth",
      principal: { id: "alice", type: "user" },
    };
    const needSignIn = new Error("SUBAGENT_SIGN_IN_REQUIRED");
    const authorization: AuthorizationPort = {
      buildApprovalResponseAuth: () => ({
        getToken: () => Promise.reject(new Error("unused")),
        requireAuth: () => {
          throw new Error("unused");
        },
      }),
      consumeCallbacks(step) {
        const result = consumeAuthorizationCallbacks(step);
        const pending = step.ctx.get(PendingAuthorizationResultKey);
        const code = pending?.[0]?.callback.params.code;
        if (typeof code === "string") storedToken = code;
        return result;
      },
      createToolAuth: () => ({
        getToken: async () => {
          if (storedToken === undefined) throw needSignIn;
          return { token: storedToken };
        },
        requireAuth: () => {
          throw needSignIn;
        },
        run: (execute) =>
          Promise.resolve()
            .then(execute)
            .catch((error) => {
              if (error === needSignIn) return requestAuthorization([challenge]);
              throw error;
            }),
      }),
      handleAuthorizationError: async (error) => {
        if (error === needSignIn) return requestAuthorization([challenge]);
        throw error;
      },
      settleEndingSignIns: async () => undefined,
      stepSignInWaiter: () => undefined,
    };

    const parentModel = createScriptedModel([
      {
        toolCall: {
          id: "del-1",
          input: { prompt: "Run auth probe.", target: "worker" },
          name: "agent",
        },
      },
      "Delegation authorized!",
    ]);
    const workerModel = createScriptedModel([
      { toolCall: { id: "probe-sub-1", input: {}, name: "auth_probe" } },
      "Worker authorized!",
    ]);
    let observedToken: string | undefined;
    const session = createCoreSession({
      agent: {
        defaultTools: false,
        model: parentModel.model,
        modelContextWindowTokens: 128_000,
        subagents: {
          worker: {
            defaultTools: false,
            description: "Runs authenticated probes.",
            model: workerModel.model,
            modelContextWindowTokens: 128_000,
            tools: {
              auth_probe: defineTool({
                description: "Fetch token via AuthorizationPort.",
                execute: async (_input, ctx) => {
                  const token = await ctx.getToken({
                    getToken: async () => ({ token: "unused" }),
                    principalType: "user",
                  });
                  observedToken = token.token;
                  return { token: token.token };
                },
                inputSchema: z.object({}),
              }),
            },
          },
        },
      },
      hostPorts: { authorization },
      sessionId: "core-subagent-oauth-port",
      storage: memory(),
    });

    const parked = await session.send("Delegate auth probe.");
    expect(parked.status).toBe("parked");
    const pending = await session.pending();
    expect(pending).toHaveLength(1);
    expect(pending[0]?.request.kind).toBe("sign-in");
    expect(pending[0]?.request.signIn?.url).toBe("https://auth.example/worker");
    expect(pending[0]?.origin?.interactionId).toBe("att-sub-1");

    const resumed = await session.completeAuthorization([
      {
        attemptId: "att-sub-1",
        callback: { method: "GET", params: { code: "worker-tok-123" } },
        connectionName: "worker-oauth",
      },
    ]);
    expect(resumed.status).toBe("idle");
    expect(resumed.settledTurn?.output).toBe("Delegation authorized!");
    expect(observedToken).toBe("worker-tok-123");
    expect(await session.pending()).toEqual([]);
    session.close();
  });
});
