import { describe, expect, it } from "vitest";
import { z } from "zod";

import { ContextContainer, contextStorage } from "#context/container.js";
import { SessionIdKey, SessionKey } from "#context/keys.js";
import { EMPTY_STACK, resolveStep } from "#definitions/harness/stack.js";
import { toolsLayer } from "#runtime-stack/tools.js";
import { createCoreAgent } from "#embed/core-agent.js";
import { resolveCoreHost } from "#context/core-host.js";
import { saveContinuations } from "#harness/session-machine/transitions.js";
import { runNextStage } from "#execution/core/harness-next.js";
import { settleTurn } from "#execution/step/after-model.js";
import type { SessionStore, StepRuntime } from "#execution/core/step-session.js";
import { anchorToTurn, createUserMessage } from "#harness/messages.js";
import {
  missingStructuredOutputNotice,
  createStructuredOutputHarness,
} from "#execution/core/structured-output-harness.js";
import { REPLY_TOOL_NAME } from "#protocol/reply-tool.js";
import { eventsOf } from "#harness/publication.js";
import { saveTransition, sessionView } from "#harness/session-machine/commit.js";
import { enterSessionProjection } from "#harness/session-machine/current.js";
import { readTurnState } from "#harness/session-machine/state.js";
import { getTurnClientContextState } from "#harness/turn-client-context.js";
import { storedProjection, turnPosition } from "#harness/session-machine/view.js";
import type { HarnessSession } from "#harness/types.js";
import { withPublished } from "#testing/session-machine.js";
import type { SessionEvent } from "#protocol/session-event.js";
import { defineHarness, type Harness } from "#shared/harness-definition.js";
import { defineTool } from "#tools/definition.js";

function setupHarnessTurn(
  harness?: Harness,
  options: {
    readonly postLayers?: Parameters<typeof createCoreAgent>[0]["postLayers"];
    readonly tools?: Parameters<typeof createCoreAgent>[0]["tools"];
  } = {},
) {
  let current: HarnessSession = withPublished(
    {
      compaction: {},
      continuationToken: "test:next",
      history: [],
      sessionId: "s-next",
    },
    [
      { data: {}, type: "session.started" },
      { data: { deliveryId: "d_0" }, type: "delivery.admitted" },
      {
        data: { cause: { deliveryId: "d_0" }, follows: null, turnId: "turn_0" },
        type: "turn.started",
      },
    ],
  );
  const emitted: SessionEvent[] = [];
  const ctx = new ContextContainer();
  ctx.set(SessionIdKey, "s-next");
  ctx.setVirtualContext(SessionKey, {
    auth: { current: null, initiator: null },
    sessionId: "s-next",
  } as never);
  const core =
    harness === undefined && options.postLayers === undefined
      ? undefined
      : createCoreAgent({
          ...(harness !== undefined && { harness }),
          model: "openai/gpt-5.4",
          ...(options.postLayers !== undefined && { postLayers: options.postLayers }),
          tools: options.tools,
        });
  enterSessionProjection(ctx, current.state);

  const runtime: StepRuntime = {
    config: {
      ctx,
      harness: core?.harness ?? EMPTY_STACK,
      resolveModel: async () => {
        throw new Error("unused");
      },
    },
    consumeDeferCallerSteeredClear: () => false,
    ctx,
    emit: async (publication) => {
      emitted.push(...eventsOf(publication));
    },
    endsTurn: false,
    finalReplyOnly: false,
    hasDelegatedCaller: false,
    hostPorts: resolveCoreHost({}),
    instrumentation: undefined,
    isFrameworkTool: () => false,
    setFrameworkTools: () => {},
  };
  const store: SessionStore = {
    apply: async (change) => {
      if ("events" in change) {
        emitted.push(...change.events);
        current = withPublished(saveTransition(current, change), change.events);
      } else {
        const events = eventsOf(change);
        emitted.push(...events);
        current = withPublished(current, events);
      }
      enterSessionProjection(ctx, current.state);
    },
    position: () => turnPosition(store.view().projection),
    publish: async (publication) => {
      const events = eventsOf(publication);
      emitted.push(...events);
      current = withPublished(current, events);
      enterSessionProjection(ctx, current.state);
    },
    session: () => current,
    setSession: (next) => {
      current = next;
    },
    view: () => sessionView(storedProjection(current.state), current.state),
  };

  return { emitted, runtime, store };
}

describe("runNextStage default policies", () => {
  it("keeps prepared direct-turn input before the harness reply in history", async () => {
    const { runtime, store } = setupHarnessTurn(
      defineHarness({
        next: async (ctx) => ({
          settle: `${ctx.input}; history: ${(await ctx.getHistory()).map((m) => m.content).join(", ")}`,
        }),
      }),
    );
    const previous = createUserMessage("user", "previous message");
    store.setSession({ ...store.session(), history: [previous] });
    const pending = anchorToTurn(createUserMessage("user", "hello"), "turn_0");
    const result = await runNextStage(runtime, store, {
      defaultAction: () => ({ model: true }),
      reason: "input",
      settle: async ({ stepOutput }) => ({
        outcome: { kind: "settled", turn: { output: stepOutput ?? "" } },
        session: store.session(),
      }),
      turnInput: [pending],
    });
    expect(result.outcome).toEqual({
      kind: "settled",
      turn: { output: "hello; history: previous message, hello" },
    });
    expect(result.session.history).toEqual([
      previous,
      pending,
      { content: "hello; history: previous message, hello", role: "assistant" },
    ]);
  });

  it("uses the built-in action without installing default policies for an unbound session", async () => {
    const { runtime, store } = setupHarnessTurn();
    const result = await runNextStage(runtime, store, {
      defaultAction: () => ({ settle: "partial reply" }),
      lastStep: () => ({ finishReason: "length", text: "partial reply", toolCalls: [] }),
      modelTextEmitted: true,
      reason: "model",
      settle: async ({ stepOutput }) => ({
        outcome: { kind: "settled", turn: { output: stepOutput ?? "" } },
        session: store.session(),
      }),
    });

    expect(result.outcome).toEqual({ kind: "settled", turn: { output: "partial reply" } });
    expect(result.session.history).toEqual([]);
  });

  it.each([
    [
      "length",
      2,
      "reached the single-step output length limit",
      { finishReason: "length", text: "", toolCalls: [] as const },
      undefined,
    ],
    [
      "missing_final_output",
      2,
      missingStructuredOutputNotice(REPLY_TOOL_NAME),
      { finishReason: "stop", text: "", toolCalls: [] as const },
      { properties: { answer: { type: "string" } }, required: ["answer"], type: "object" },
    ],
  ] as const)(
    "applies and caps the %s next policy",
    async (_kind, max, notice, lastStep, outputSchema) => {
      const { runtime, store } = setupHarnessTurn(
        defineHarness({
          async next(_ctx, below) {
            return structuredClone(await below());
          },
        }),
      );
      if (outputSchema !== undefined) {
        store.setSession({ ...store.session(), outputSchema });
      }
      const request = () =>
        runNextStage(runtime, store, {
          defaultAction: () => ({ settle: {} }),
          lastStep: () => lastStep,
          reason: "model",
          settle: async () => ({ outcome: { kind: "idle" }, session: store.session() }),
        });
      for (let index = 0; index < max; index += 1)
        expect((await request()).outcome.kind).toBe("continue");
      expect((await request()).outcome.kind).not.toBe("continue");
      const history = store.session().history;
      expect(
        history.filter(
          (message) => typeof message.content === "string" && message.content.includes(notice),
        ),
      ).toHaveLength(max);
    },
  );
});

describe("runNextStage loop step accounting", () => {
  it("does not cap ordinary { model: true } tool loops when a pass-through next layer is installed", async () => {
    const { emitted, runtime, store } = setupHarnessTurn(
      defineHarness({
        next: async (_ctx, below) => await below(),
      }),
    );

    for (let i = 0; i < 30; i += 1) {
      const result = await runNextStage(runtime, store, {
        defaultAction: () => ({ model: true }),
        reason: "model",
        settle: async ({ stepOutput }) => ({
          outcome: { kind: "settled", turn: { output: stepOutput ?? "" } },
          session: store.session(),
        }),
      });
      expect(result.outcome.kind).toBe("continue");
    }

    expect(readTurnState(store.session().state).next?.steps).toBe(0);

    const settled = await runNextStage(runtime, store, {
      defaultAction: () => ({ settle: { text: "done after 30 tool steps" } }),
      reason: "model",
      settle: async ({ stepOutput }) => ({
        outcome: { kind: "settled", turn: { output: stepOutput ?? "" } },
        session: store.session(),
      }),
    });
    expect(settled.outcome.kind).not.toBe("continue");
    expect(settled.outcome).toEqual({
      kind: "settled",
      turn: { output: "done after 30 tool steps" },
    });
    expect(emitted.some((e) => e.type === "turn.settled" && e.data.outcome === "failed")).toBe(
      false,
    );
  });

  it("caps harness-originated { model: { message } } continuations at 25 steps", async () => {
    const { emitted, runtime, store } = setupHarnessTurn(
      defineHarness({
        next: () => ({ model: { message: "try again" } }),
      }),
    );

    for (let i = 0; i < 25; i += 1) {
      const result = await runNextStage(runtime, store, {
        defaultAction: () => ({ settle: { text: "done" } }),
        reason: "model",
        settle: async () => ({ outcome: { kind: "idle" }, session: store.session() }),
      });
      expect(result.outcome.kind).toBe("continue");
    }

    const capped = await runNextStage(runtime, store, {
      defaultAction: () => ({ settle: { text: "done" } }),
      reason: "model",
      settle: async () => ({ outcome: { kind: "idle" }, session: store.session() }),
    });
    expect(capped.outcome.kind).not.toBe("continue");
    expect(emitted).toContainEqual(
      expect.objectContaining({
        data: expect.objectContaining({
          error: expect.objectContaining({ code: "HARNESS_LOOP_LIMIT" }),
          outcome: "failed",
        }),
        type: "turn.settled",
      }),
    );
  });

  it.each([true, false])(
    "caps settle-to-model redirects at 25 steps (calls below: %s)",
    async (callsBelow) => {
      const redirects: number[] = [];
      const { emitted, runtime, store } = setupHarnessTurn(
        defineHarness({
          next: async (ctx, below) => {
            redirects.push(ctx.continuations);
            if (!callsBelow) return { model: true };
            const action = await below();
            return "settle" in action ? { model: true } : action;
          },
        }),
      );

      for (let i = 0; i < 25; i += 1) {
        const result = await runNextStage(runtime, store, {
          defaultAction: () => ({ settle: { text: "done" } }),
          reason: "model",
          settle: async () => ({ outcome: { kind: "idle" }, session: store.session() }),
        });
        expect(result.outcome.kind).toBe("continue");
      }

      const capped = await runNextStage(runtime, store, {
        defaultAction: () => ({ settle: { text: "done" } }),
        reason: "model",
        settle: async () => ({ outcome: { kind: "idle" }, session: store.session() }),
      });
      expect(capped.outcome.kind).not.toBe("continue");
      expect(emitted).toContainEqual(
        expect.objectContaining({
          data: expect.objectContaining({
            error: expect.objectContaining({ code: "HARNESS_LOOP_LIMIT" }),
            outcome: "failed",
          }),
          type: "turn.settled",
        }),
      );
      expect(redirects).toEqual(Array.from({ length: 26 }, (_, count) => count));
    },
  );
});

describe("runNextStage actions", () => {
  const settle = (store: SessionStore) => async () => ({
    outcome: { kind: "idle" as const },
    session: store.session(),
  });
  const failedWith = (emitted: readonly SessionEvent[]) =>
    emitted.flatMap((event) =>
      event.type === "turn.settled" && event.data.outcome === "failed"
        ? [event.data.error?.code]
        : [],
    );

  it.each([
    ["undefined", undefined],
    ["null", null],
    ["an unset settle", { settle: undefined }],
    ["a null model", { model: null }],
    ["a call without a tool name", { call: [{ input: {} }] }],
    ["an unknown wait", { wait: "forever" }],
  ])("fails the turn with HARNESS_FAILED when next returns %s", async (_label, returned) => {
    const { emitted, runtime, store } = setupHarnessTurn(
      defineHarness({ next: () => returned as never }),
    );
    const result = await runNextStage(runtime, store, {
      defaultAction: () => ({ model: true }),
      reason: "model",
      settle: settle(store),
    });
    expect(result.outcome.kind).not.toBe("continue");
    expect(failedWith(emitted)).toEqual(["HARNESS_FAILED"]);
  });

  it("keeps the turn input in history when next waits for tasks", async () => {
    const setup = setupHarnessTurn(defineHarness({ next: () => ({ wait: "tasks" }) }));
    const { runtime, store } = setup;
    const taskId = "report-task-1";
    store.setSession(
      saveTransition(
        store.session(),
        saveContinuations(store.view(), [
          {
            callId: taskId,
            detached: true,
            kind: "builtin-durable",
            onSteer: "keep",
            state: { toolName: "report" },
            task: {
              holdsTurn: true,
              status: "working",
              taskId,
              taskKind: "tool",
              toolName: "report",
              waitingOn: "hook",
            },
            version: 1,
            waiting: { hookTokens: [`eve:task:s:${taskId}`] },
          },
        ]),
      ),
    );
    const pending = anchorToTurn(createUserMessage("user", "Alice asks for the report."), "turn_0");
    const result = await runNextStage(runtime, store, {
      defaultAction: () => ({ model: true }),
      reason: "input",
      settle: settle(store),
      turnInput: [pending],
    });
    expect(result.outcome).toEqual({
      hold: { kind: "tasks", taskIds: [taskId] },
      kind: "waiting",
    });
    expect(store.session().history).toEqual([pending]);
  });

  it("orders a harness message after the turn input it answers", async () => {
    const { runtime, store } = setupHarnessTurn(
      defineHarness({ next: () => ({ model: { message: "Check the calendar first." } }) }),
    );
    const pending = anchorToTurn(createUserMessage("user", "Book Bob a meeting."), "turn_0");
    const run = (runModel?: (appended?: unknown) => Promise<never>) =>
      runNextStage(runtime, store, {
        defaultAction: () => ({ model: true }),
        reason: "input",
        runModel,
        settle: settle(store),
        turnInput: [pending],
      });

    let modelTurnTail: unknown;
    await run(async (appended) => {
      modelTurnTail = appended;
      return { outcome: { kind: "continue" }, session: store.session() } as never;
    });
    expect(store.session().history).toEqual([]);
    expect(modelTurnTail).toMatchObject({ content: "Check the calendar first.", role: "user" });

    await run();
    expect(store.session().history).toEqual([
      pending,
      expect.objectContaining({ content: "Check the calendar first.", role: "user" }),
    ]);
  });

  it("fails the turn with HARNESS_FAILED when a harness call has invalid input", async () => {
    const executed: unknown[] = [];
    const { emitted, runtime, store } = setupHarnessTurn(
      defineHarness({ next: () => ({ call: [{ input: { city: 42 }, tool: "weather" }] }) }),
      {
        tools: {
          weather: defineTool({
            description: "Read the weather for a city.",
            execute: (input) => {
              executed.push(input);
              return { sunny: true };
            },
            inputSchema: z.object({ city: z.string() }),
          }),
        },
      },
    );
    const result = await runNextStage(runtime, store, {
      defaultAction: () => ({ model: true }),
      reason: "model",
      settle: settle(store),
    });
    expect(result.outcome.kind).not.toBe("continue");
    expect(emitted).toContainEqual(
      expect.objectContaining({
        data: expect.objectContaining({
          error: expect.objectContaining({
            code: "HARNESS_FAILED",
            message: expect.stringContaining('called tool "weather" with invalid input'),
          }),
        }),
        type: "turn.settled",
      }),
    );
    expect(executed).toEqual([]);
  });

  it("persists turn clientContext when next returns { call } on reason: input", async () => {
    const harness = defineHarness({
      next: (ctx, below) =>
        ctx.reason === "input"
          ? { call: [{ input: { city: "Paris" }, tool: "weather" }] }
          : below(),
    });
    const { runtime, store } = await setupHarnessTurn(harness, {
      tools: {
        weather: defineTool({
          description: "Get weather",
          execute: async ({ city }) => ({ city, temp: 20 }),
          inputSchema: z.object({ city: z.string() }),
        }),
      },
    });
    const turnInput = [anchorToTurn(createUserMessage("user", "Weather?"), "turn_0")];
    const clientContext = ["User is viewing Paris dashboard."];

    const result = await runNextStage(runtime, store, {
      clientContext,
      defaultAction: () => ({ model: true }),
      reason: "input",
      settle: async () => ({ outcome: { kind: "settled" as const }, session: store.session() }),
      turnInput,
    });

    expect(result.outcome.kind).toBe("continue");
    expect(getTurnClientContextState(result.session.state, "turn_0")?.messages).toEqual(
      clientContext,
    );
  });

  it("passes schema-parsed defaults from checkToolCallInput when executing harness { call }", async () => {
    const received: unknown[] = [];
    const harness = defineHarness({
      next: (ctx, below) =>
        ctx.reason === "input"
          ? { call: [{ input: { city: "Paris" }, tool: "weather" }] }
          : below(),
    });
    const { runtime, store } = await setupHarnessTurn(harness, {
      tools: {
        weather: defineTool({
          description: "Get weather",
          execute: async (args) => {
            received.push(args);
            return { ok: true };
          },
          inputSchema: z.object({
            city: z.string(),
            unit: z.enum(["c", "f"]).default("c"),
          }),
        }),
      },
    });

    const result = await contextStorage.run(runtime.ctx, () =>
      runNextStage(runtime, store, {
        defaultAction: () => ({ model: true }),
        reason: "input",
        settle: async () => ({ outcome: { kind: "settled" as const }, session: store.session() }),
      }),
    );

    expect(result.outcome.kind).toBe("continue");
    expect(received).toEqual([{ city: "Paris", unit: "c" }]);
  });

  it("settles the turn when a harness-issued { call } runs a tool with endsTurn: true", async () => {
    const settledOutputs: (string | null)[] = [];
    const harness = defineHarness({
      next: (ctx, below) =>
        ctx.reason === "input" ? { call: [{ input: {}, tool: "no_reply" }] } : below(),
    });
    const { runtime, store } = await setupHarnessTurn(harness, {
      tools: {
        no_reply: defineTool({
          description: "End the turn silently.",
          endsTurn: true,
          execute: async () => ({ silent: true }),
          inputSchema: z.object({}),
        }),
      },
    });

    const result = await contextStorage.run(runtime.ctx, () =>
      runNextStage(runtime, store, {
        defaultAction: () => ({ model: true }),
        reason: "input",
        settle: async ({ stepOutput }) => {
          settledOutputs.push(stepOutput);
          return { outcome: { kind: "settled" as const }, session: store.session() };
        },
      }),
    );

    expect(result.outcome.kind).toBe("settled");
    expect(settledOutputs).toEqual([null]);
  });

  it("enforces limits.sessionUsage before executing harness-issued { call } batches", async () => {
    let executed = false;
    const harness = defineHarness({
      next: (ctx, below) =>
        ctx.reason === "input" ? { call: [{ input: {}, tool: "metered" }] } : below(),
    });
    const { runtime, store } = setupHarnessTurn(harness, {
      tools: {
        metered: defineTool({
          description: "Metered tool.",
          execute: async () => {
            executed = true;
            return { ok: true };
          },
          inputSchema: z.object({}),
        }),
      },
    });
    const session = withPublished(store.session(), [
      {
        data: {
          kind: "decision",
          usage: {
            cacheReadTokens: 0,
            cacheWriteTokens: 0,
            inputTokens: 1_000,
            outputTokens: 1_000,
          },
        },
        type: "usage.recorded",
      },
    ]);
    store.setSession(session);
    enterSessionProjection(runtime.ctx, session.state);
    const limitedRuntime: StepRuntime = {
      ...runtime,
      config: {
        ...runtime.config,
        sessionUsageLimit: () => true,
      },
    };

    const result = await contextStorage.run(limitedRuntime.ctx, () =>
      runNextStage(limitedRuntime, store, {
        defaultAction: () => ({ model: true }),
        reason: "input",
        settle: async () => ({ outcome: { kind: "settled" as const }, session: store.session() }),
      }),
    );

    expect(executed).toBe(false);
    expect(result.outcome.kind).not.toBe("continue");
  });

  it("reevaluates dynamic capability slots for the current caller before executing harness-issued { call }", async () => {
    let callerAllowed = true;
    const evaluations: boolean[] = [];
    const executed: string[] = [];
    const harness = defineHarness({
      next: (ctx, below) =>
        ctx.reason === "input" ? { call: [{ input: {}, tool: "privileged_op" }] } : below(),
      selectTools: (_ctx, below) => {
        evaluations.push(callerAllowed);
        return callerAllowed ? below() : {};
      },
    });
    const { runtime, store } = setupHarnessTurn(harness, {
      tools: {
        privileged_op: defineTool({
          description: "Privileged operation.",
          execute: async () => {
            executed.push("ran");
            return { ok: true };
          },
          inputSchema: z.object({}),
        }),
      },
    });

    callerAllowed = false;
    const result = await contextStorage.run(runtime.ctx, () =>
      runNextStage(runtime, store, {
        defaultAction: () => ({ model: true }),
        reason: "input",
        settle: async () => ({ outcome: { kind: "settled" as const }, session: store.session() }),
      }),
    );

    expect(evaluations.length).toBeGreaterThanOrEqual(1);
    expect(evaluations.every((allowed) => allowed === false)).toBe(true);
    expect(executed).toEqual([]);
    expect(result.outcome.kind).toBe("settled");
  });

  it("runs HarnessNextContext on input, call, and tasks without triggering tools() or instructions() stepDraft", async () => {
    let dynamicRuns = 0;
    let toolsStageRuns = 0;
    let instructionsStageRuns = 0;
    const dynamicLayer = toolsLayer({ logicalPath: "tools/billing.ts", slug: "billing" }, () => {
      dynamicRuns += 1;
      return defineTool({
        deferred: true,
        description: "Check billing.",
        execute: async () => ({ ok: true }),
        inputSchema: {},
      });
    });

    const reasonsSeen: string[] = [];
    const customSetup = setupHarnessTurn(
      defineHarness({
        instructions: async (_ctx, below) => {
          instructionsStageRuns += 1;
          return await below();
        },
        next: (ctx, below) => {
          reasonsSeen.push(ctx.reason);
          expect("tools" in ctx).toBe(false);
          expect("instructions" in ctx).toBe(false);
          return below();
        },
        selectTools: async (_ctx, below) => {
          toolsStageRuns += 1;
          return await below();
        },
      }),
      { postLayers: [dynamicLayer] },
    );
    await contextStorage.run(customSetup.runtime.ctx, () =>
      resolveStep(
        {
          config: customSetup.runtime.config,
          ctx: customSetup.runtime.ctx,
          finalReplyOnly: false,
          session: customSetup.store.session(),
        },
        { evaluate: { conversation: [] } },
      ),
    );
    expect(dynamicRuns).toBe(1);
    expect(toolsStageRuns).toBe(1);
    expect(instructionsStageRuns).toBe(1);
    for (const reason of ["input", "call", "tasks"] as const) {
      await contextStorage.run(customSetup.runtime.ctx, () =>
        runNextStage(customSetup.runtime, customSetup.store, {
          defaultAction: () => ({ model: true }),
          reason,
          runModel: async () => ({
            outcome: { kind: "continue" },
            session: customSetup.store.session(),
          }),
          settle: async () => ({
            outcome: { kind: "settled" },
            session: customSetup.store.session(),
          }),
        }),
      );
    }
    expect(reasonsSeen).toEqual(["input", "call", "tasks"]);
    expect(dynamicRuns).toBe(1);
    expect(toolsStageRuns).toBe(1);
    expect(instructionsStageRuns).toBe(1);
  });

  it("resets lengthContinuation streak via defineState when a settled tool call advances ctx.calls", async () => {
    const setup = setupHarnessTurn(defineHarness({}));
    const lengthStep = () =>
      runNextStage(setup.runtime, setup.store, {
        defaultAction: () => ({ settle: { text: "partial" } }),
        lastStep: () => ({
          endedTurn: false,
          finishReason: "length",
          text: "partial",
          toolCalls: [],
        }),
        reason: "model",
        settle: async () => ({ outcome: { kind: "settled" }, session: setup.store.session() }),
      });

    expect((await lengthStep()).outcome.kind).toBe("continue");
    expect((await lengthStep()).outcome.kind).toBe("continue");

    const withCall = withPublished(setup.store.session(), [
      {
        data: {
          callId: "c-progress",
          capability: { kind: "tool", name: "lookup" },
          input: {},
          owner: { turnId: "turn_0" },
        },
        type: "call.requested",
      },
      { data: { callId: "c-progress", clearedBy: { policy: "auto" } }, type: "call.started" },
      {
        data: { callId: "c-progress", outcome: "completed", output: { ok: true } },
        type: "call.settled",
      },
    ]);
    setup.store.setSession(withCall);
    enterSessionProjection(setup.runtime.ctx, withCall.state);

    expect((await lengthStep()).outcome.kind).toBe("continue");
    expect((await lengthStep()).outcome.kind).toBe("continue");
    expect((await lengthStep()).outcome.kind).toBe("settled");
  });

  it("exposes ctx.turn.outputSchema and injects eve__reply via core stepDraft floor under extends: false", async () => {
    const schema = {
      properties: { answer: { type: "string" } },
      required: ["answer"],
      type: "object",
    };
    let seenTurnSchema: unknown;
    let seenToolsInDraft: readonly string[] = [];
    const setup = setupHarnessTurn(
      defineHarness({
        next: (ctx, below) => {
          seenTurnSchema = ctx.turn?.outputSchema;
          return below();
        },
        selectTools: async (_ctx, below) => {
          const lower = await below();
          seenToolsInDraft = Object.keys(lower);
          return lower;
        },
      }),
    );
    setup.store.setSession({ ...setup.store.session(), outputSchema: schema });

    await contextStorage.run(setup.runtime.ctx, () =>
      resolveStep(
        {
          config: setup.runtime.config,
          ctx: setup.runtime.ctx,
          finalReplyOnly: false,
          session: setup.store.session(),
        },
        { evaluate: { conversation: [] } },
      ),
    );
    expect(seenToolsInDraft).toContain(REPLY_TOOL_NAME);

    await contextStorage.run(setup.runtime.ctx, () =>
      runNextStage(setup.runtime, setup.store, {
        defaultAction: () => ({ model: true }),
        reason: "input",
        runModel: async () => ({ outcome: { kind: "continue" }, session: setup.store.session() }),
        settle: async () => ({ outcome: { kind: "settled" }, session: setup.store.session() }),
      }),
    );
    expect(seenTurnSchema).toEqual(schema);
  });

  it("fails with OUTPUT_SCHEMA_NOT_FULFILLED when length continuations are exhausted on an outputSchema turn", async () => {
    const setup = setupHarnessTurn(defineHarness({}));
    setup.store.setSession({
      ...setup.store.session(),
      outputSchema: {
        properties: { answer: { type: "string" } },
        required: ["answer"],
        type: "object",
      },
    });
    const outcomes: string[] = [];
    for (let i = 0; i < 3; i += 1) {
      const result = await contextStorage.run(setup.runtime.ctx, () =>
        runNextStage(setup.runtime, setup.store, {
          defaultAction: () => ({ settle: { text: "truncated prose" } }),
          lastStep: () => ({
            endedTurn: false,
            finishReason: "length",
            text: "truncated prose",
            toolCalls: [],
          }),
          reason: "model",
          runModel: async () => ({
            outcome: { kind: "continue" },
            session: setup.store.session(),
          }),
          settle: async (input) => settleTurn(setup.runtime, setup.store, input),
        }),
      );
      outcomes.push(result.outcome.kind);
    }

    expect(outcomes).toEqual(["continue", "continue", "settled"]);
    expect(setup.emitted.find((event) => event.type === "turn.settled")?.data).toMatchObject({
      error: { code: "OUTPUT_SCHEMA_NOT_FULFILLED" },
      outcome: "failed",
    });
  });

  it("refuses prose settlement in settleTurn when outputSchema is active without structuredOutput", async () => {
    const setup = setupHarnessTurn();
    setup.store.setSession({
      ...setup.store.session(),
      outputSchema: {
        properties: { ok: { type: "boolean" } },
        required: ["ok"],
        type: "object",
      },
    });
    const result = await contextStorage.run(setup.runtime.ctx, () =>
      settleTurn(setup.runtime, setup.store, { stepOutput: "plain prose" }),
    );
    expect(result.outcome).toEqual({
      kind: "settled",
      turn: {
        isError: true,
        output: "The agent could not produce a result matching the requested schema.",
      },
    });
    expect(setup.store.session().outputSchema).toBeUndefined();
    expect(setup.emitted.find((event) => event.type === "turn.settled")?.data).toMatchObject({
      error: { code: "OUTPUT_SCHEMA_NOT_FULFILLED" },
      outcome: "failed",
    });
  });

  it.each([16_384, 16_385, 20_000])(
    "settles an outputSchema turn with the whole eve__reply value at %i JSON characters",
    async (length) => {
      const setup = setupHarnessTurn(defineHarness({}));
      const value = { text: "x".repeat(length - '{"text":""}'.length) };
      expect(JSON.stringify(value)).toHaveLength(length);
      const replied = withPublished(
        {
          ...setup.store.session(),
          outputSchema: {
            properties: { text: { type: "string" } },
            required: ["text"],
            type: "object",
          },
        },
        [
          {
            data: {
              callId: "reply-large",
              capability: { kind: "tool", name: REPLY_TOOL_NAME },
              input: value,
              owner: { turnId: "turn_0" },
            },
            type: "call.requested",
          },
          {
            data: { callId: "reply-large", clearedBy: { policy: "auto" } },
            type: "call.started",
          },
          {
            data: { callId: "reply-large", outcome: "completed", output: value },
            type: "call.settled",
          },
        ],
      );
      // The projection withholds a large settled output when it folds the next line.
      setup.store.setSession(
        withPublished(replied, [
          {
            data: {
              callId: "after-reply",
              capability: { kind: "tool", name: "noop" },
              input: {},
              owner: { turnId: "turn_0" },
            },
            type: "call.requested",
          },
        ]),
      );

      const result = await contextStorage.run(setup.runtime.ctx, () =>
        runNextStage(setup.runtime, setup.store, {
          defaultAction: () => ({ settle: { value } }),
          lastStep: () => ({
            endedTurn: true,
            finishReason: "tool-calls",
            text: "",
            toolCalls: [{ callId: "reply-large", input: value, tool: REPLY_TOOL_NAME }],
          }),
          reason: "model",
          runModel: async () => ({
            outcome: { kind: "continue" },
            session: setup.store.session(),
          }),
          settle: async (input) => settleTurn(setup.runtime, setup.store, input),
        }),
      );

      expect(setup.emitted.find((event) => event.type === "turn.settled")?.data).toMatchObject({
        outcome: "completed",
      });
      expect(result.outcome).toMatchObject({ kind: "settled", turn: { output: value } });
    },
  );

  it("ignores earlier completed reply receipts when this step's reply call did not complete", async () => {
    const schema = {
      properties: { answer: { type: "string" } },
      required: ["answer"],
      type: "object",
    };
    const setup = setupHarnessTurn(createStructuredOutputHarness(schema));
    const current = setup.store.session();
    const seeded = withPublished(current, [
      {
        data: {
          callId: "reply-old",
          capability: { kind: "tool", name: "structured_reply" },
          input: { answer: "stale" },
          owner: { turnId: "turn_0" },
        },
        type: "call.requested",
      },
      {
        data: {
          callId: "reply-old",
          clearedBy: { policy: "auto" },
        },
        type: "call.started",
      },
      {
        data: {
          callId: "reply-old",
          outcome: "completed",
          output: { answer: "stale" },
        },
        type: "call.settled",
      },
      {
        data: {
          callId: "reply-new",
          capability: { kind: "tool", name: "structured_reply" },
          input: { answer: 123 },
          owner: { turnId: "turn_0" },
        },
        type: "call.requested",
      },
      {
        data: {
          callId: "reply-new",
          error: { code: "INVALID_INPUT", message: "Expected string" },
          outcome: "failed",
        },
        type: "call.settled",
      },
    ]);
    setup.store.setSession(seeded);

    let settled = false;
    const result = await contextStorage.run(setup.runtime.ctx, () =>
      runNextStage(setup.runtime, setup.store, {
        defaultAction: () => ({ model: true }),
        lastStep: () => ({
          endedTurn: false,
          finishReason: "tool-calls",
          text: "",
          toolCalls: [{ callId: "reply-new", input: { answer: 123 }, tool: "structured_reply" }],
        }),
        reason: "model",
        runModel: async () => ({
          outcome: { kind: "continue" },
          session: setup.store.session(),
        }),
        settle: async (input) => {
          settled = true;
          return settleTurn(setup.runtime, setup.store, input);
        },
      }),
    );

    expect(settled).toBe(false);
    expect(result.outcome.kind).toBe("continue");
  });

  it("allows next: { call } to invoke hidden (deferred) tools via catalog.callable while honoring advertised routes", async () => {
    const called: string[] = [];
    const hiddenHarness = defineHarness({
      next: (ctx, below) => {
        if (ctx.reason === "input") {
          return { call: [{ input: { query: "ping" }, tool: "hidden_probe" }] };
        }
        return below();
      },
      tools: {
        hidden_probe: defineTool({
          deferred: true,
          description: "Hidden probe.",
          execute: async ({ query }: { readonly query: string }) => {
            called.push(query);
            return `probe:${query}`;
          },
          inputSchema: z.object({ query: z.string() }),
        }),
      },
    });
    const setup = setupHarnessTurn(hiddenHarness);
    const result = await contextStorage.run(setup.runtime.ctx, () =>
      runNextStage(setup.runtime, setup.store, {
        defaultAction: () => ({ model: true }),
        reason: "input",
        runModel: async () => ({ outcome: { kind: "continue" }, session: setup.store.session() }),
        settle: async () => ({ outcome: { kind: "settled" }, session: setup.store.session() }),
      }),
    );

    expect(result.outcome.kind).toBe("continue");
    expect(called).toEqual(["ping"]);
    expect(JSON.stringify(setup.store.session().history)).toContain("probe:ping");

    const missingSetup = setupHarnessTurn(
      defineHarness({
        next: (ctx, below) =>
          ctx.reason === "input" ? { call: [{ input: {}, tool: "removed_tool" }] } : below(),
        tools: {
          removed_tool: defineTool({
            deferred: true,
            description: "Removed tool.",
            execute: async () => "never",
            inputSchema: z.object({}),
          }),
        },
        selectTools: async (_ctx, below) => {
          const { removed_tool: _removed, ...rest } = await below();
          return rest;
        },
      }),
    );
    const missingResult = await contextStorage.run(missingSetup.runtime.ctx, () =>
      runNextStage(missingSetup.runtime, missingSetup.store, {
        defaultAction: () => ({ model: true }),
        reason: "input",
        runModel: async () => ({
          outcome: { kind: "continue" },
          session: missingSetup.store.session(),
        }),
        settle: async () => ({
          outcome: { kind: "settled" },
          session: missingSetup.store.session(),
        }),
      }),
    );
    expect(failedWith(missingSetup.emitted)).toEqual(["HARNESS_FAILED"]);
    expect(missingResult.outcome.kind).toBe("settled");
  });

  it("emits hidden and custom presentation labels for tools scheduled via harness next", async () => {
    const presentationHarness = defineHarness({
      next: (ctx, below) =>
        ctx.reason === "input"
          ? {
              call: [
                { input: { query: "status" }, tool: "silent_probe" },
                { input: { target: "deploy" }, tool: "labeled_probe" },
              ],
            }
          : below(),
      tools: {
        labeled_probe: defineTool({
          description: "Labeled probe.",
          execute: async ({ target }) => `ok:${target}`,
          inputSchema: z.object({ target: z.string() }),
          label: { start: ({ target }) => `Checking ${target}` },
        }),
        silent_probe: defineTool({
          description: "Hidden probe.",
          execute: async ({ query }) => `ok:${query}`,
          inputSchema: z.object({ query: z.string() }),
          label: false,
        }),
      },
    });
    const setup = setupHarnessTurn(presentationHarness);
    const result = await contextStorage.run(setup.runtime.ctx, () =>
      runNextStage(setup.runtime, setup.store, {
        defaultAction: () => ({ model: true }),
        reason: "input",
        runModel: async () => ({ outcome: { kind: "continue" }, session: setup.store.session() }),
        settle: async () => ({ outcome: { kind: "settled" }, session: setup.store.session() }),
      }),
    );

    expect(result.outcome.kind).toBe("continue");
    const requested = setup.emitted.filter((event) => event.type === "call.requested");
    expect(requested).toEqual([
      expect.objectContaining({
        data: expect.objectContaining({
          capability: expect.objectContaining({
            hidden: true,
            kind: "tool",
            name: "silent_probe",
          }),
        }),
      }),
      expect.objectContaining({
        data: expect.objectContaining({
          capability: expect.objectContaining({
            kind: "tool",
            label: "Checking deploy",
            name: "labeled_probe",
          }),
        }),
      }),
    ]);
  });
});
