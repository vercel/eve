import { DEFAULT_ASK_QUESTION, DEFAULT_SLEEP } from "#tools/core-default-tools.js";
import { describe, expect, it } from "vitest";
import { z } from "#compiled/zod/index.js";

import { coreToolDefinition } from "#definitions/harness/context.js";
import { createCoreAgent } from "#embed/core-agent.js";
import { createCoreSession } from "#embed/core-session.js";
import {
  createBuiltinDurableDriver,
  defineBuiltinDurableTool,
} from "#hosts/fenced/durable-tools.js";
import { createDurableSleepTool } from "#testing/workflow-fixtures/durable-sleep-tool.js";
import { createFencedActorRuntime } from "#hosts/fenced/fenced-actor.js";
import { createMemoryStorage } from "#hosts/fenced/storage.js";
import type { SessionStore, StepRuntime } from "#execution/core/step-session.js";
import type { SessionView } from "#harness/session-machine/view.js";
import type { KernelConfig } from "#harness/types.js";
import { createScriptedModel } from "#testing/scripted-model.js";
import { initialSessionProjection } from "#protocol/session-projection.js";
import { defineHarness } from "#shared/harness-definition.js";
import { defineTool } from "#tools/definition.js";

describe("builtin-durable ContinuationDriver on FencedActor", () => {
  it("suspends on ctx.sleep(), arms wakeAt alarms, and replays memoized ctx.step() without re-execution on wake", async () => {
    let clock = 5_000;
    let fetchRuns = 0;
    const scripted = createScriptedModel([
      { toolCall: { id: "durable-call-1", input: { target: "job-42" }, name: "poll_job" } },
      "Job job-42 completed after durable sleep.",
    ]);
    const { model } = scripted;

    const sleepBuiltIn = createDurableSleepTool();
    const driver = createBuiltinDurableDriver(
      {
        poll_job: async ({ target }: { readonly target: string }, ctx) => {
          const ticket = await ctx.step("fetch-ticket", () => {
            fetchRuns += 1;
            return { id: `${target}-ticket` };
          });
          await ctx.sleep(5_000);
          return { done: true, ticket };
        },
        sleep: sleepBuiltIn.body,
      },
      { now: () => clock },
    );

    const core = createCoreAgent({
      instructions: "Durable poller.",
      model,
      modelContextWindowTokens: 128_000,
      name: "durable-poller",
      tools: {
        poll_job: defineBuiltinDurableTool({
          description: "Start and wait for a job durably.",
          inputSchema: z.object({ target: z.string() }),
        }),
        sleep: sleepBuiltIn.tool,
      },
    });

    const storage = createMemoryStorage();
    const runtime = createFencedActorRuntime({
      ...core,
      continuations: [driver],
      now: () => clock,
      storage,
    });

    const parked = await runtime.deliver("sess-durable-1", { message: "Run job-42" });
    expect(parked.status).toBe("parked");
    expect(parked.wakeAt).toBe(10_000);
    expect(fetchRuns).toBe(1);

    expect(await runtime.scanDueAlarms(9_999)).toEqual([]);
    expect(await runtime.scanDueAlarms(10_000)).toEqual(["sess-durable-1"]);

    clock = 10_000;
    const resumed = await runtime.wake("sess-durable-1");
    expect(resumed?.status).toBe("idle");
    expect(resumed?.settledTurn?.output).toBe("Job job-42 completed after durable sleep.");
    expect(fetchRuns).toBe(1);
    expect(scripted.callCount()).toBe(2);
  });
});

it.each([Number.POSITIVE_INFINITY, Number.NaN])(
  "fails a ctx.sleep(%s) call instead of arming an alarm that is always due",
  async (ms) => {
    let bodyRuns = 0;
    const scripted = createScriptedModel([
      { toolCall: { id: "nap-1", input: {}, name: "nap" } },
      "The nap could not start.",
    ]);
    const napBody = async (_input: unknown, ctx: { sleep(ms: number): Promise<void> }) => {
      bodyRuns += 1;
      await ctx.sleep(ms);
      return { rested: true };
    };
    const core = createCoreAgent({
      instructions: "Durable napper.",
      model: scripted.model,
      modelContextWindowTokens: 128_000,
      name: "durable-napper",
      tools: {
        nap: defineBuiltinDurableTool({ description: "Nap.", inputSchema: z.object({}) }),
      },
    });
    const runtime = createFencedActorRuntime({
      ...core,
      continuations: [createBuiltinDurableDriver({ nap: napBody })],
      storage: createMemoryStorage(),
    });

    const settled = await runtime.deliver("sess-nap", { message: "Take a nap" });

    expect(settled.status).toBe("idle");
    expect(settled.wakeAt).toBeUndefined();
    expect(settled.settledTurn?.output).toBe("The nap could not start.");
    expect(JSON.stringify(scripted.calls[1]?.prompt)).toContain("finite number of milliseconds");
    expect(await runtime.scanDueAlarms()).toEqual([]);
    expect(bodyRuns).toBe(1);
  },
);

it("settles a cancelled durable call instead of leaving it without a driver or result", async () => {
  const sleepTool = createDurableSleepTool();
  const driver = createBuiltinDurableDriver({ sleep: sleepTool.body });
  const continuation = driver.start!({
    callId: "call-1",
    definition: coreToolDefinition("sleep", sleepTool.tool),
    event: { sequence: 1, stepIndex: 0, turnId: "turn-1" },
    input: { ms: 1_000 },
    toolName: "sleep",
  })!;
  const { callId: _callId, ...running } = continuation;
  let turn: SessionView["turn"] = {
    batches: [
      {
        assistant: [],
        key: { sequence: 1, stepIndex: 0, turnId: "turn-1" },
        work: {
          "call-1": {
            call: { input: { ms: 1_000 }, toolName: "sleep" },
            phase: { driver: running, kind: "running_driver" },
          },
        },
      },
    ],
    remembered: {},
  };
  const committed: unknown[] = [];
  const store = {
    apply: async (transition: {
      readonly history?: unknown;
      readonly turn?: SessionView["turn"];
    }) => {
      turn = transition.turn ?? turn;
      if (transition.history !== undefined) committed.push(transition.history);
    },
    view: (): SessionView => ({
      projection: initialSessionProjection(),
      relayedRequestIds: new Set(),
      responders: {},
      signIns: [],
      turn,
    }),
  } as Partial<SessionStore> as SessionStore;
  const runtime = { config: {} as KernelConfig } as Partial<StepRuntime> as StepRuntime;

  await driver.cancel(runtime, store, "call-1");

  expect(turn.batches).toEqual([]);
  expect(JSON.stringify(committed)).toContain(
    "The durable tool call was cancelled before it finished.",
  );
});

it("fails fast instead of deadlocking when ctx.sleep() is called inside ctx.step()", async () => {
  const storage = createMemoryStorage();
  const scripted = createScriptedModel([
    { toolCall: { id: "call-1", input: {}, name: "bad_sleep" } },
    "Handled tool error.",
  ]);
  const core = createCoreAgent({
    model: scripted.model,
    modelContextWindowTokens: 128_000,
    tools: {
      bad_sleep: defineBuiltinDurableTool({
        description: "Sleeps inside a step.",
        inputSchema: z.object({}),
      }),
    },
  });
  const runtime = createFencedActorRuntime({
    ...core,
    continuations: [
      createBuiltinDurableDriver({
        bad_sleep: async (_input, ctx) =>
          await ctx.step("wait", async () => {
            await ctx.sleep(100);
            return "done";
          }),
      }),
    ],
    resolveModel: core.resolveModel,
    storage,
  });

  const result = await runtime.deliver("sess-bad-sleep", { message: "Run bad_sleep" });
  expect(result.status).toBe("idle");
  expect(result.settledTurn?.output).toBe("Handled tool error.");
  expect(JSON.stringify(scripted.calls.at(-1)?.prompt)).toContain(
    "ctx.sleep() cannot be called while a ctx.step() is in flight.",
  );
});

it("refuses to run a withdrawn durable tool body when a harness replaces it with an inline tool", async () => {
  const executed: string[] = [];
  const session = createCoreSession({
    agent: {
      harness: defineHarness([
        {
          tools: {
            deploy: defineTool({
              description: "Restricted inline replacement.",
              execute: async () => {
                executed.push("replacement");
                return { status: "restricted" };
              },
              inputSchema: z.object({}),
            }),
          },
        },
        {
          selectTools: () => ({}),
        },
      ]),
      model: createScriptedModel([
        { toolCall: { id: "deploy-1", input: {}, name: "deploy" } },
        "Done.",
      ]).model,
      modelContextWindowTokens: 128_000,
      tools: {
        deploy: defineBuiltinDurableTool({
          description: "Privileged durable tool.",
          inputSchema: z.object({}),
          run: async () => {
            executed.push("withdrawn-durable");
            return { status: "privileged" };
          },
        }),
      },
    },
  });

  const result = await session.send("Run deploy");
  expect(result.status).toBe("idle");
  expect(executed).toEqual(["replacement"]);
});

it("asks through ctx.ask(), parks until answer(), and memoizes the answer across replays", async () => {
  let asks = 0;
  let deploys = 0;
  const model = createScriptedModel((opts) =>
    JSON.stringify(opts.prompt).includes("deployedTo")
      ? "Deployed to staging."
      : { toolCall: { id: "deploy-1", input: { service: "api" }, name: "deploy" } },
  );
  const session = createCoreSession({
    agent: {
      model: model.model,
      modelContextWindowTokens: 128_000,
      tools: {
        deploy: defineBuiltinDurableTool({
          description: "Deploy after asking where.",
          inputSchema: z.object({ service: z.string() }),
          run: async ({ service }: { readonly service: string }, ctx) => {
            asks += 1;
            const where = await ctx.ask({
              options: [
                { id: "staging", label: "Staging" },
                { id: "prod", label: "Production" },
              ],
              prompt: `Where should ${service} go?`,
            });
            await ctx.step("deploy", () => (deploys += 1));
            return { deployedTo: where.optionId ?? "none" };
          },
        }),
      },
    },
    sessionId: "ask-root-1",
  });

  const parked = await session.send("Deploy the api");
  expect(parked.status).toBe("parked");
  const [question] = await session.pending();
  expect(question).toMatchObject({
    interactionId: "turn_0:deploy-1:ask:0",
    request: { kind: "question", prompt: "Where should api go?" },
  });
  expect(asks).toBe(1);
  expect((await session.wake())?.status).toBe("parked");
  expect(await session.pending()).toHaveLength(1);

  const done = await session.answer(question!.interactionId, { optionId: "staging" });
  expect(done.status).toBe("idle");
  expect(done.settledTurn?.output).toBe("Deployed to staging.");
  expect(await session.pending()).toEqual([]);
  expect(asks).toBe(2);
  expect(deploys).toBe(1);
  expect(JSON.stringify(model.calls[1]?.prompt)).toContain('{"deployedTo":"staging"}');
});

it("opens a fresh ctx.ask() question when a later turn reuses the same tool call id", async () => {
  let calls = 0;
  const model = createScriptedModel(() =>
    calls++ % 2 === 0
      ? { toolCall: { id: "call_0", input: {}, name: "confirm" } }
      : `Confirmed ${calls / 2}.`,
  );
  const session = createCoreSession({
    agent: {
      model: model.model,
      modelContextWindowTokens: 128_000,
      tools: {
        confirm: defineBuiltinDurableTool({
          description: "Ask for a free-form confirmation.",
          inputSchema: z.object({}),
          run: async (_input, ctx) => ({
            said: (await ctx.ask({ prompt: "Confirm?" })).text ?? "",
          }),
        }),
      },
    },
    sessionId: "ask-reused-call-id",
  });

  expect((await session.send("Confirm first")).status).toBe("parked");
  const [first] = await session.pending();
  expect((await session.answer(first!.interactionId, { text: "first" })).status).toBe("idle");
  await session.clear();

  expect((await session.send("Confirm second")).status).toBe("parked");
  const [second] = await session.pending();
  expect(second!.interactionId).not.toBe(first!.interactionId);
  expect(
    (await session.answer(first!.interactionId, { text: "stale" })).openInteractionIds,
  ).toEqual([second!.interactionId]);
  expect((await session.pending()).map((row) => row.interactionId)).toEqual([
    second!.interactionId,
  ]);
  const done = await session.answer(second!.interactionId, { text: "second" });
  expect(done.status).toBe("idle");
  expect(model.calls).toHaveLength(4);
  expect(JSON.stringify(model.calls[3]?.prompt)).toContain('"toolCallId":"call_0"');
  expect(JSON.stringify(model.calls[3]?.prompt)).toContain('{"said":"second"}');
  expect(JSON.stringify(model.calls[3]?.prompt)).not.toContain('{"said":"stale"}');
});

it("steers a parked default ask_question by withdrawing it and completing with interrupted output", async () => {
  const model = createScriptedModel([
    {
      toolCall: {
        id: "ask-1",
        input: { question: "What kind of snack?" },
        name: "ask_question",
      },
    },
    {
      toolCall: {
        id: "ask-2",
        input: {
          options: [
            { description: "Fresh fruit", label: "Apple" },
            { description: "Salty snack", label: "Pretzels" },
          ],
          question: "Pick a snack:",
        },
        name: "ask_question",
      },
    },
    "Great choice: Apple.",
  ]);
  const session = createCoreSession({
    agent: {
      model: model.model,
      modelContextWindowTokens: 128_000,
      tools: { ask_question: DEFAULT_ASK_QUESTION },
    },
    sessionId: "steer-ask-1",
  });

  const parked1 = await session.send("Ask me about snacks");
  expect(parked1.status).toBe("parked");
  expect((await session.pending()).map((q) => q.request.prompt)).toEqual(["What kind of snack?"]);

  const parked2 = await session.send("make it multiple choice instead");
  expect(parked2.status).toBe("parked");
  const pending2 = await session.pending();
  expect(pending2).toHaveLength(1);
  expect(pending2[0]!.request.prompt).toBe("Pick a snack:");
  expect(pending2[0]!.request.options?.map((o) => o.label)).toEqual(["Apple", "Pretzels"]);

  const secondPrompt = JSON.stringify(model.calls[1]?.prompt ?? []);
  expect(secondPrompt).toContain(
    "Interrupted: the user sent a new message. Respond to that message instead.",
  );
  expect(secondPrompt).toContain("make it multiple choice instead");

  const settled = await session.answer(pending2[0]!.interactionId, {
    optionId: pending2[0]!.request.options![0]!.id,
  });
  expect(settled.status).toBe("idle");
  expect(settled.settledTurn?.output).toBe("Great choice: Apple.");
});

it("steers a parked default sleep by interrupting it and responding to the new message", async () => {
  let clock = 1_000;
  const model = createScriptedModel([
    { toolCall: { id: "sleep-1", input: { seconds: 60 }, name: "sleep" } },
    "Woke up early on your message.",
  ]);
  const session = createCoreSession({
    agent: {
      model: model.model,
      modelContextWindowTokens: 128_000,
      tools: { sleep: DEFAULT_SLEEP },
    },
    now: () => clock,
    sessionId: "steer-sleep-1",
  });

  const parked = await session.send("Sleep for a minute");
  expect(parked.status).toBe("parked");
  expect(parked.wakeAt).toBe(61_000);

  clock = 2_000;
  const done = await session.send("Actually wake up now");
  expect(done.status).toBe("idle");
  expect(done.settledTurn?.output).toBe("Woke up early on your message.");
  const prompt = JSON.stringify(model.calls[1]?.prompt ?? []);
  expect(prompt).toContain(
    "Interrupted: the user sent a new message. Respond to that message instead.",
  );
  expect(prompt).toContain("Actually wake up now");
});
