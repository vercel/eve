import type { ModelMessage, ToolSet, TypedToolCall } from "ai";

import { contextStorage } from "#context/container.js";
import { harnessObserverContext } from "#definitions/harness/context.js";
import { hasStage, once, runOnion, stepCatalog } from "#definitions/harness/stack.js";
import { enforceBudget, humanInputContext, parkBatch } from "#execution/hitl/intake.js";
import { toAiSdkMessage } from "#execution/model-port/message-codec.js";
import { endsTurnTools } from "#execution/model-port/call/tools.js";
import type { HarnessStepResult } from "#execution/model-port/step-hooks.js";
import { callsEndTurn } from "#execution/step/after-model.js";
import {
  failTurn,
  prepareModelCall,
  stepSourceOf,
  type SessionStore,
  type StepRuntime,
} from "#execution/core/step-session.js";
import { executeCalls } from "#execution/tool-port/call-executor.js";
import { checkToolCallInput } from "#execution/tool-port/tool-call-io.js";
import { isToolResultError } from "#harness/action-result-helpers.js";
import {
  getTurnClientContextState,
  setTurnClientContextState,
} from "#harness/turn-client-context.js";
import { createFrameworkUserMessage, type HarnessModelMessage } from "#harness/messages.js";
import { requestCalls } from "#harness/session-machine/calls.js";
import { completeParts } from "#harness/session-machine/content.js";
import { changeHistory } from "#harness/session-machine/history.js";
import { setNextState } from "#harness/session-machine/transitions.js";
import type { StepResult } from "#harness/types.js";
import { activeTurnIdOf } from "#protocol/session-projection.js";
import type { CallRow } from "#protocol/session-projection/tables.js";
import { nextTaskHold } from "#kernel/session-state.js";
import type { EveModelMessage } from "#shared/eve-message.js";
import type {
  HarnessAction,
  HarnessLastStep,
  HarnessNextCall,
  HarnessNextContext,
  HarnessObserverContext,
} from "#shared/harness-definition.js";
import { toErrorMessage } from "#shared/errors.js";
import { isObject } from "#shared/guards.js";
import type { JsonObject, JsonValue } from "#shared/json.js";
import { definedFields } from "#shared/objects.js";

const MAX_HARNESS_NEXT_STEPS = 25;

export interface RunNextInput {
  readonly reason: "input" | "model" | "call" | "tasks";
  readonly defaultAction: () => HarnessAction;
  readonly lastStep?: () => HarnessLastStep;
  readonly clientContext?: readonly string[];
  readonly turnInput?: readonly ModelMessage[];
  readonly modelResult?: HarnessStepResult;
  readonly modelTextEmitted?: boolean;
  readonly runModel?: (appended?: HarnessModelMessage) => Promise<StepResult>;
  readonly settle: (input: {
    readonly result?: HarnessStepResult;
    readonly stepOutput: string | null;
    readonly structuredOutput?: JsonValue;
  }) => Promise<StepResult>;
  readonly abortSignal?: AbortSignal;
}

export async function runNextStage(
  runtime: StepRuntime,
  store: SessionStore,
  input: RunNextInput,
): Promise<StepResult> {
  const stack = runtime.config.harness;
  const nextLayers = hasStage(stack, "next")
    ? stack.layers.flatMap((layer, index) => {
        const fn = layer.definition?.next;
        return typeof fn === "function" ? [{ fn, key: `${layer.label}:${index}` }] : [];
      })
    : [];
  const workingTasks =
    runtime.hostPorts.host.backgroundTasks?.workingTaskIds(store.session()) ?? [];
  const currentState = store.view().turn.next ?? {
    continuations: {},
    steps: 0,
    tags: {},
  };
  const view = store.view().projection.view;
  const turnId = activeTurnIdOf(store.view().projection);
  const turnStart = turnId === undefined ? undefined : view.turns[turnId]?.introducedAt;
  const calls = settledTurnCalls(view.calls, turnStart, currentState.tags);
  const lastStep = input.lastStep?.();

  const session = store.session();
  const history = session.history;
  let baseCtx: HarnessObserverContext | undefined;
  const contextOf = (): HarnessObserverContext =>
    (baseCtx ??= harnessObserverContext(runtime.ctx, {
      history: input.turnInput === undefined ? history : [...history, ...input.turnInput],
      ...(session.outputSchema !== undefined && { outputSchema: session.outputSchema }),
      sessionId: session.sessionId,
      view,
    }));

  const incremented = new Set<string>();
  const defaultAction = once(input.defaultAction);
  const runLayers = () =>
    runOnion(
      nextLayers,
      undefined,
      async (layer, _, below) => {
        let belowAction: HarnessAction | undefined;
        const context: HarnessNextContext = {
          ...contextOf(),
          calls,
          continuations: currentState.continuations[layer.key] ?? 0,
          lastStep,
          reason: input.reason,
          workingTasks,
        };
        const chosen = validateAction(
          await layer.fn(context, async () => (belowAction = await below())),
        );
        if (
          ("model" in chosen || "call" in chosen) &&
          !("model" in (belowAction ?? (await defaultAction())))
        ) {
          incremented.add(layer.key);
        }
        return chosen;
      },
      defaultAction,
    );
  let action: HarnessAction;
  try {
    action =
      nextLayers.length === 0
        ? await defaultAction()
        : await contextStorage.run(runtime.ctx, runLayers);
  } catch (error) {
    if (!(error instanceof InvalidHarnessActionError)) throw error;
    return failTurn(runtime, store, error, "HARNESS_FAILED");
  }
  const nextContinuations: Record<string, number> = { ...currentState.continuations };
  for (const key of incremented) {
    nextContinuations[key] = (nextContinuations[key] ?? 0) + 1;
  }

  const saveNextState = async (patch: {
    readonly lastReason?: "call";
    readonly steps?: number;
    readonly tags?: Readonly<Record<string, string>>;
  }) => {
    await store.apply(
      setNextState(
        store.view(),
        definedFields({
          continuations: nextContinuations,
          lastReason: patch.lastReason,
          steps: patch.steps ?? currentState.steps,
          tags: patch.tags ?? currentState.tags,
        }),
      ),
    );
  };

  const failHarness = (msg: string, code = "HARNESS_FAILED") =>
    failTurn(runtime, store, new Error(msg), code);

  if ("fail" in action) {
    const f = action.fail;
    return failHarness(
      typeof f === "string" ? f : f.message,
      typeof f === "string" ? "HARNESS_FAILED" : (f.code ?? "HARNESS_FAILED"),
    );
  }

  if ("wait" in action) {
    if (workingTasks.length === 0) {
      return failHarness(
        'Harness "next" returned `{ wait: "tasks" }` with no running background tasks.',
      );
    }
    commitNextInput(store, input);
    await saveNextState({});
    if (turnId !== undefined) {
      const session = store.session();
      store.setSession({
        ...session,
        state: nextTaskHold.write(session.state, { turnId, taskIds: workingTasks }),
      });
    }
    return {
      outcome: { kind: "waiting", hold: { kind: "tasks", taskIds: workingTasks } },
      session: store.session(),
    };
  }

  if ("settle" in action) {
    commitNextInput(store, input);
    const structuredOutput = typeof action.settle === "string" ? undefined : action.settle.value;
    const text = typeof action.settle === "string" ? action.settle : action.settle.text;
    const emitReply = async (
      part: Parameters<typeof completeParts>[0][number],
      content: string,
    ) => {
      await store.publish(completeParts([part], { turnId: turnId! }));
      store.setSession(
        changeHistory(store.session(), { append: [{ content, role: "assistant" }] }),
      );
    };
    if (structuredOutput !== undefined && turnId !== undefined) {
      await emitReply(
        {
          kind: "result",
          partId: `harness_result_${turnId}_${store.position().sequence}`,
          phase: "reply",
          value: structuredOutput,
        },
        JSON.stringify(structuredOutput),
      );
      return await input.settle({
        result: input.modelResult,
        stepOutput: null,
        structuredOutput,
      });
    }
    if (text && !input.modelTextEmitted && turnId !== undefined) {
      await emitReply(
        {
          kind: "text",
          partId: `harness_reply_${turnId}_${store.position().sequence}`,
          phase: "reply",
          value: text,
        },
        text,
      );
    }
    return await input.settle({ result: input.modelResult, stepOutput: text ?? null });
  }

  const countsAsHarnessStep =
    "call" in action || ("model" in action && (action.model !== true || incremented.size > 0));
  const nextSteps = countsAsHarnessStep ? currentState.steps + 1 : currentState.steps;
  if (countsAsHarnessStep && nextSteps > MAX_HARNESS_NEXT_STEPS) {
    return failHarness(
      `Harness "next" exceeded the maximum of ${MAX_HARNESS_NEXT_STEPS} loop steps in one turn.`,
      "HARNESS_LOOP_LIMIT",
    );
  }

  if ("model" in action) {
    const message = action.model === true ? undefined : action.model.message;
    const appended = harnessMessage(message);
    if (
      nextLayers.length > 0 ||
      incremented.size > 0 ||
      countsAsHarnessStep ||
      currentState.lastReason !== undefined
    ) {
      await saveNextState({ steps: nextSteps });
    }
    if (input.runModel !== undefined && (input.turnInput?.length ?? 0) > 0) {
      return await input.runModel(appended);
    }
    commitNextInput(store, input);
    if (appended !== undefined) {
      store.setSession(changeHistory(store.session(), { append: [appended] }));
    }
    if (input.runModel !== undefined) return await input.runModel();
    return { outcome: { kind: "continue" }, session: store.session() };
  }

  commitNextInput(store, input);
  return await executeHarnessCalls(runtime, store, action.call, {
    abortSignal: input.abortSignal ?? runtime.config.abortSignal,
    nextSteps,
    saveNextState,
    settle: input.settle,
    tags: currentState.tags,
  });
}

function commitNextInput(store: SessionStore, input: RunNextInput): void {
  const turnId = activeTurnIdOf(store.view().projection);
  if (input.clientContext?.length && turnId !== undefined) {
    const current = store.session();
    store.setSession(
      setTurnClientContextState(current, {
        insertionIndex:
          getTurnClientContextState(current.state, turnId)?.insertionIndex ??
          current.history.length,
        messages: input.clientContext,
        turnId,
      }),
    );
  }
  if (input.turnInput !== undefined) {
    store.setSession(changeHistory(store.session(), { append: input.turnInput }));
  }
}

function harnessMessage(
  message: string | EveModelMessage | undefined,
): HarnessModelMessage | undefined {
  return message === undefined
    ? undefined
    : typeof message === "string"
      ? createFrameworkUserMessage("execution.retry", message)
      : (toAiSdkMessage(message) as HarnessModelMessage);
}

async function executeHarnessCalls(
  runtime: StepRuntime,
  store: SessionStore,
  requested: readonly { readonly tool: string; readonly input?: unknown; readonly tag?: string }[],
  options: {
    readonly abortSignal?: AbortSignal;
    readonly nextSteps: number;
    readonly saveNextState: (patch: {
      readonly lastReason?: "call";
      readonly steps?: number;
      readonly tags?: Readonly<Record<string, string>>;
    }) => Promise<void>;
    readonly settle: RunNextInput["settle"];
    readonly tags: Readonly<Record<string, string>>;
  },
): Promise<StepResult> {
  const failHarness = (msg: string) => failTurn(runtime, store, new Error(msg), "HARNESS_FAILED");
  if (!requested.length)
    return failHarness('Harness "next" returned `{ call: [] }` with no tool calls.');
  const blocked =
    (await enforceBudget(runtime, store, store.session().history)) ??
    (await prepareModelCall(runtime, store, {
      clientContext: undefined,
      messages: [...store.session().history],
    }));
  if (blocked !== undefined) return blocked;

  const event = store.position();
  const { turnId } = event;
  const catalog = await stepCatalog(stepSourceOf(runtime, store));
  const nextTags: Record<string, string> = { ...options.tags };
  const toolCalls: TypedToolCall<ToolSet>[] = [];
  for (const [index, entry] of requested.entries()) {
    const resolved = catalog.resolve({ input: entry.input ?? {}, toolName: entry.tool });
    if (!resolved) {
      return failHarness(
        `Harness "next" requested tool "${entry.tool}", which is not in this step's catalog.`,
      );
    }
    const callId = `harness_${turnId}_${options.nextSteps}_${index}`;
    const checked = await checkToolCallInput(resolved.definition, resolved.call.input, callId);
    if (checked.kind !== "valid") {
      return failHarness(
        `Harness "next" called tool "${entry.tool}" with invalid input: ${checked.kind === "invalid" ? checked.message : toErrorMessage(checked.error)}`,
      );
    }
    if (entry.tag !== undefined) nextTags[callId] = entry.tag;
    toolCalls.push({
      input: checked.value,
      toolCallId: callId,
      toolName: resolved.call.toolName,
      type: "tool-call",
    } as TypedToolCall<ToolSet>);
  }

  await store.publish(
    requestCalls(
      toolCalls.map((c) => ({
        action: {
          callId: c.toolCallId,
          input: c.input as JsonObject,
          kind: "tool-call" as const,
          toolName: c.toolName,
        },
        owner: { turnId },
      })),
    ),
  );

  const batch = await executeCalls(
    toolCalls.map(({ input, toolCallId: callId, toolName }) => ({ callId, input, toolName })),
    {
      abortSignal: options.abortSignal,
      approvalMemory: humanInputContext(store).approvalMemory,
      beforeToolStart: async () => {
        await runtime.config.checkpoint?.(store.session());
      },
      continuations: runtime.config.continuations,
      ctx: runtime.ctx,
      event: { sequence: event.sequence, stepIndex: event.stepIndex, turnId },
      messages: store.session().history,
      mode: "evaluate",
      publish: store.publish,
      tools: catalog,
    },
  );
  const parts = [...batch.settled, ...batch.denied].map(({ part }) => part);
  const assistantMessage: ModelMessage = { content: [...toolCalls], role: "assistant" };
  const responseMessages: ModelMessage[] = parts.length
    ? [assistantMessage, { content: parts, role: "tool" }]
    : [assistantMessage];

  await options.saveNextState({ lastReason: "call", steps: options.nextSteps, tags: nextTags });
  const endsTurn = await callsEndTurn(
    batch.settled.map(({ part }) => ({
      failed: isToolResultError(part.output),
      output: part.output.type === "json" ? part.output.value : part.output,
      toolCallId: part.toolCallId,
      toolName: part.toolName,
    })),
    endsTurnTools(catalog, true),
  );

  if (
    batch.asks.length ||
    batch.workflow.length ||
    batch.continuations.length ||
    batch.promoted.length ||
    batch.signIns.length
  ) {
    return await parkBatch(
      runtime,
      store,
      {
        ...(endsTurn && { endsTurn: true as const }),
        event: { sequence: event.sequence, stepIndex: event.stepIndex, turnId },
        messages: responseMessages,
        tools: catalog,
      },
      {
        asks: batch.asks,
        clearances: batch.clearances,
        continuations: batch.continuations,
        promoted: batch.promoted,
        signIns: batch.signIns,
        workflowCalls: batch.workflow.map(({ callId: toolCallId, input, toolName }) => ({
          input,
          toolCallId,
          toolName,
        })),
      },
    );
  }

  store.setSession(changeHistory(store.session(), { append: responseMessages }));
  return endsTurn
    ? await options.settle({ stepOutput: null })
    : { outcome: { kind: "continue" }, session: store.session() };
}

function settledTurnCalls(
  calls: Readonly<Record<string, CallRow>>,
  turnStart: number | undefined,
  tags: Readonly<Record<string, string>>,
): readonly HarnessNextCall[] {
  if (turnStart === undefined) return [];
  return Object.values(calls).flatMap((row) =>
    row.introducedAt < turnStart || row.status !== "settled"
      ? []
      : [
          definedFields<HarnessNextCall>({
            callId: row.callId,
            error: row.error?.message,
            input: row.input,
            output: row.output,
            status:
              row.outcome === "completed"
                ? "completed"
                : row.outcome === "rejected"
                  ? "denied"
                  : row.outcome === "interrupted" || row.outcome === "abandoned"
                    ? "cancelled"
                    : "failed",
            tag: Object.hasOwn(tags, row.callId) ? tags[row.callId] : undefined,
            tool: row.capability.name,
          }),
        ],
  );
}

class InvalidHarnessActionError extends Error {}

const ACTION_KEYS = ["model", "call", "settle", "fail", "wait"] as const;

function validateAction(action: unknown): HarnessAction {
  if (!isObject(action)) {
    throw new InvalidHarnessActionError(
      'Harness "next" must return an action object (model, call, settle, fail, or wait).',
    );
  }
  const keys = ACTION_KEYS.filter((k) => k in action);
  if (keys.length !== 1) {
    throw new InvalidHarnessActionError(
      `Harness "next" must return an action with one key; got ${keys.join(", ") || "none"}.`,
    );
  }
  const [key] = keys as [(typeof ACTION_KEYS)[number]];
  const v = action[key];
  const optStr = (f: unknown) => f === undefined || typeof f === "string";
  const ok =
    key === "model"
      ? v === true ||
        (isObject(v) && (optStr(v.message) || (isObject(v.message) && "role" in v.message)))
      : key === "call"
        ? Array.isArray(v) &&
          v.every((e) => isObject(e) && typeof e.tool === "string" && optStr(e.tag))
        : key === "settle"
          ? typeof v === "string" || (isObject(v) && optStr(v.text))
          : key === "fail"
            ? typeof v === "string" ||
              (isObject(v) && typeof v.message === "string" && optStr(v.code))
            : v === "tasks";
  if (!ok)
    throw new InvalidHarnessActionError(`Harness "next" returned an invalid \`${key}\` action.`);
  return action as HarnessAction;
}
