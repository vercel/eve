import type { ModelMessage, ToolSet, TypedToolCall } from "ai";

import { harnessContext, partsOf, toPublicTools } from "#definitions/harness/context.js";
import {
  currentModel,
  hasStage,
  modelSnapshotOf,
  once,
  runOnion,
  stepCatalog,
  stepDraft,
} from "#definitions/harness/stack.js";
import { withOutputSchemaLayer } from "#execution/core/structured-output-harness.js";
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
import {
  MODEL_ONLY_NEXT_STAGE,
  type HarnessAction,
  type HarnessContext,
  type HarnessLastStep,
  type HarnessModelSnapshot,
  type HarnessNextCall,
  type HarnessNextContext,
  type HarnessTool,
  type InstructionBlock,
} from "#shared/harness-definition.js";
import { toErrorMessage } from "#shared/errors.js";
import { isObject } from "#shared/guards.js";
import type { JsonObject, JsonValue } from "#shared/json.js";

const MAX_HARNESS_NEXT_STEPS = 25;

export interface NextStageSnapshot {
  readonly instructions: readonly InstructionBlock[];
  readonly model: HarnessModelSnapshot | undefined;
  readonly tools: Readonly<Record<string, HarnessTool>>;
}

export interface RunNextInput {
  readonly reason: "input" | "model" | "call" | "tasks";
  readonly defaultAction: () => HarnessAction;
  readonly lastStep?: () => HarnessLastStep;
  readonly snapshot?: NextStageSnapshot;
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
  const stack = withOutputSchemaLayer(
    runtime.config.harness,
    store.session().outputSchema,
    runtime.config.backgroundTasks,
  );
  const nextLayers = hasStage(stack, "next")
    ? stack.layers.flatMap((layer, index) => {
        const fn = layer.definition?.next;
        return typeof fn === "function" &&
          (input.reason === "model" || !(MODEL_ONLY_NEXT_STAGE in fn))
          ? [{ fn, key: `${layer.label}:${index}` }]
          : [];
      })
    : [];
  const workingTasks = runtime.config.backgroundTasks?.workingTaskIds(store.session()) ?? [];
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

  const history = store.session().history;
  let baseCtx: HarnessContext | undefined;
  const contextOf = async () => {
    if (baseCtx !== undefined) return baseCtx;
    let snapshot = input.snapshot;
    if (snapshot === undefined) {
      const draft = await stepDraft(stepSourceOf(runtime, store), undefined, undefined, {
        metadataOnly: true,
      });
      snapshot = {
        instructions: partsOf(await draft.system()),
        model: modelSnapshotOf(currentModel(runtime.ctx)),
        tools: toPublicTools(await draft.tools()),
      };
    }
    return (baseCtx = harnessContext(runtime.ctx, {
      ...snapshot,
      history: input.turnInput === undefined ? history : [...history, ...input.turnInput],
      sessionId: store.session().sessionId,
      view,
    }));
  };

  const incremented = new Set<string>();
  const defaultAction = once(input.defaultAction);
  let action: HarnessAction;
  try {
    action =
      nextLayers.length === 0
        ? await defaultAction()
        : await runOnion(
            nextLayers,
            undefined,
            async (layer, _, below) => {
              let belowAction: HarnessAction | undefined;
              const context: HarnessNextContext = {
                ...(await contextOf()),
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
      setNextState(store.view(), {
        continuations: nextContinuations,
        ...(patch.lastReason !== undefined && { lastReason: patch.lastReason }),
        steps: patch.steps ?? currentState.steps,
        tags: patch.tags ?? currentState.tags,
      }),
    );
  };

  if ("fail" in action) {
    const message = typeof action.fail === "string" ? action.fail : action.fail.message;
    const code =
      typeof action.fail === "string" ? "HARNESS_FAILED" : (action.fail.code ?? "HARNESS_FAILED");
    return failTurn(runtime, store, new Error(message), code);
  }

  if ("wait" in action) {
    if (workingTasks.length === 0) {
      return failTurn(
        runtime,
        store,
        new Error('Harness "next" returned `{ wait: "tasks" }` with no running background tasks.'),
        "HARNESS_FAILED",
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
    if (structuredOutput !== undefined && turnId !== undefined) {
      const partId = `harness_result_${turnId}_${store.position().sequence}`;
      await store.publish(
        completeParts([{ kind: "result", partId, phase: "reply", value: structuredOutput }], {
          turnId,
        }),
      );
      store.setSession(
        changeHistory(store.session(), {
          append: [{ content: JSON.stringify(structuredOutput), role: "assistant" }],
        }),
      );
      return await input.settle({
        result: input.modelResult,
        stepOutput: null,
        structuredOutput,
      });
    }
    if (text !== undefined && text.length > 0 && !input.modelTextEmitted && turnId !== undefined) {
      const partId = `harness_reply_${turnId}_${store.position().sequence}`;
      await store.publish(
        completeParts([{ kind: "text", partId, phase: "reply", value: text }], { turnId }),
      );
      store.setSession(
        changeHistory(store.session(), {
          append: [{ content: text, role: "assistant" }],
        }),
      );
    }
    return await input.settle({ result: input.modelResult, stepOutput: text ?? null });
  }

  const countsAsHarnessStep =
    "call" in action || ("model" in action && (action.model !== true || incremented.size > 0));
  const nextSteps = countsAsHarnessStep ? currentState.steps + 1 : currentState.steps;
  if (countsAsHarnessStep && nextSteps > MAX_HARNESS_NEXT_STEPS) {
    return failTurn(
      runtime,
      store,
      new Error(
        `Harness "next" exceeded the maximum of ${MAX_HARNESS_NEXT_STEPS} loop steps in one turn.`,
      ),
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
  if (input.clientContext !== undefined && input.clientContext.length > 0 && turnId !== undefined) {
    const current = store.session();
    const existing = getTurnClientContextState(current.state, turnId);
    store.setSession(
      setTurnClientContextState(current, {
        insertionIndex: existing?.insertionIndex ?? current.history.length,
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
  if (message === undefined) return undefined;
  return typeof message === "string"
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
  if (requested.length === 0) {
    return failTurn(
      runtime,
      store,
      new Error('Harness "next" returned `{ call: [] }` with no tool calls.'),
      "HARNESS_FAILED",
    );
  }

  const overBudget = await enforceBudget(runtime, store, store.session().history);
  if (overBudget !== undefined) return overBudget;

  const failed = await prepareModelCall(runtime, store, {
    clientContext: undefined,
    messages: [...store.session().history],
  });
  if (failed !== undefined) return failed;

  const { sequence, stepIndex, turnId } = store.position();
  const catalog = await stepCatalog(stepSourceOf(runtime, store));
  const nextTags: Record<string, string> = { ...options.tags };
  const toolCalls: TypedToolCall<ToolSet>[] = [];

  for (const [index, entry] of requested.entries()) {
    const resolved = catalog.resolve({ input: entry.input ?? {}, toolName: entry.tool });
    if (resolved === undefined) {
      return failTurn(
        runtime,
        store,
        new Error(
          `Harness "next" requested tool "${entry.tool}", which is not in this step's catalog.`,
        ),
        "HARNESS_FAILED",
      );
    }
    const callId = `harness_${turnId}_${options.nextSteps}_${index}`;
    const checked = await checkToolCallInput(resolved.definition, resolved.call.input, callId);
    if (checked.kind !== "valid") {
      return failTurn(
        runtime,
        store,
        new Error(
          `Harness "next" called tool "${entry.tool}" with invalid input: ${checked.kind === "invalid" ? checked.message : toErrorMessage(checked.error)}`,
        ),
        "HARNESS_FAILED",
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
      toolCalls.map((call) => ({
        action: {
          callId: call.toolCallId,
          input: call.input as JsonObject,
          kind: "tool-call" as const,
          toolName: call.toolName,
        },
        owner: { turnId },
      })),
    ),
  );

  const event = { sequence, stepIndex, turnId };
  const batch = await executeCalls(
    toolCalls.map(({ input, toolCallId, toolName }) => ({ callId: toolCallId, input, toolName })),
    {
      abortSignal: options.abortSignal,
      approvalMemory: humanInputContext(store).approvalMemory,
      beforeToolStart: async () => {
        await runtime.config.checkpoint?.(store.session());
      },
      continuations: runtime.config.continuations,
      ctx: runtime.ctx,
      event,
      messages: store.session().history,
      mode: "evaluate",
      publish: store.publish,
      tools: catalog,
    },
  );
  const parts = [...batch.settled, ...batch.denied].map(({ part }) => part);
  const assistantMessage: ModelMessage = { content: [...toolCalls], role: "assistant" };
  const responseMessages: ModelMessage[] =
    parts.length > 0 ? [assistantMessage, { content: parts, role: "tool" }] : [assistantMessage];

  await options.saveNextState({
    lastReason: "call",
    steps: options.nextSteps,
    tags: nextTags,
  });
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
    batch.asks.length > 0 ||
    batch.workflow.length > 0 ||
    batch.continuations.length > 0 ||
    batch.promoted.length > 0 ||
    batch.signIns.length > 0
  ) {
    return await parkBatch(
      runtime,
      store,
      {
        ...(endsTurn && { endsTurn: true as const }),
        event,
        messages: responseMessages,
        tools: catalog,
      },
      {
        asks: batch.asks,
        clearances: batch.clearances,
        continuations: batch.continuations,
        promoted: batch.promoted,
        signIns: batch.signIns,
        workflowCalls: batch.workflow.map(({ callId, input, toolName }) => ({
          input,
          toolCallId: callId,
          toolName,
        })),
      },
    );
  }

  store.setSession(changeHistory(store.session(), { append: responseMessages }));
  if (endsTurn) return await options.settle({ stepOutput: null });
  return { outcome: { kind: "continue" }, session: store.session() };
}

function settledTurnCalls(
  calls: Readonly<Record<string, CallRow>>,
  turnStart: number | undefined,
  tags: Readonly<Record<string, string>>,
): readonly HarnessNextCall[] {
  if (turnStart === undefined) return [];
  const result: HarnessNextCall[] = [];
  for (const row of Object.values(calls)) {
    if (row.introducedAt < turnStart || row.status !== "settled") continue;
    const status =
      row.outcome === "completed"
        ? "completed"
        : row.outcome === "rejected"
          ? "denied"
          : row.outcome === "interrupted" || row.outcome === "abandoned"
            ? "cancelled"
            : "failed";
    const tag = Object.hasOwn(tags, row.callId) ? tags[row.callId] : undefined;
    result.push({
      callId: row.callId,
      ...(row.error !== undefined && { error: row.error.message }),
      input: row.input,
      ...(row.output !== undefined && { output: row.output }),
      status,
      ...(tag !== undefined && { tag }),
      tool: row.capability.name,
    });
  }
  return result;
}

class InvalidHarnessActionError extends Error {}

const ACTION_KEYS = ["model", "call", "settle", "fail", "wait"] as const;

function validateAction(action: unknown): HarnessAction {
  if (!isObject(action)) {
    throw new InvalidHarnessActionError(
      'Harness "next" must return an action object (`model`, `call`, `settle`, `fail`, or `wait`).',
    );
  }
  const keys = ACTION_KEYS.filter((key) => key in action);
  if (keys.length !== 1) {
    throw new InvalidHarnessActionError(
      `Harness "next" must return an action with exactly one key (model, call, settle, fail, or wait); got ${keys.join(", ") || "none"}.`,
    );
  }
  const [key] = keys as [(typeof ACTION_KEYS)[number]];
  if (!validActionValue(key, action[key])) {
    throw new InvalidHarnessActionError(`Harness "next" returned an invalid \`${key}\` action.`);
  }
  return action as HarnessAction;
}

function validActionValue(key: (typeof ACTION_KEYS)[number], value: unknown): boolean {
  const optionalString = (field: unknown) => field === undefined || typeof field === "string";
  switch (key) {
    case "model":
      return (
        value === true ||
        (isObject(value) &&
          (optionalString(value.message) || (isObject(value.message) && "role" in value.message)))
      );
    case "call":
      return (
        Array.isArray(value) &&
        value.every(
          (entry) => isObject(entry) && typeof entry.tool === "string" && optionalString(entry.tag),
        )
      );
    case "settle":
      return typeof value === "string" || (isObject(value) && optionalString(value.text));
    case "fail":
      return (
        typeof value === "string" ||
        (isObject(value) && typeof value.message === "string" && optionalString(value.code))
      );
    case "wait":
      return value === "tasks";
  }
}
