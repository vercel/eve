import type { ModelMessage, ToolSet, TypedToolCall } from "ai";

import { contextStorage } from "#context/container.js";
import { hostOf } from "#context/core-host.js";
import { harnessObserverContext } from "#definitions/harness/context.js";
import { hasStage, once, runOnion, stepCatalogFromTable } from "#definitions/harness/stack.js";
import { enforceBudget } from "#execution/core/budget.js";
import { inspectContinuations } from "#execution/core/continuation-driver.js";
import { parkOrDispatchBatch, resolveHitlHandlers } from "#execution/core/hitl-handlers.js";
import { toAiSdkMessage } from "#execution/model-port/message-codec.js";
import { callsEndTurn } from "#execution/model-port/call/ends-turn.js";
import { endsTurnTools } from "#execution/model-port/call/tools.js";
import type { HarnessStepResult } from "#execution/model-port/step-hooks.js";
import {
  failTurn,
  prepareModelCall,
  workingTaskIdsOf,
  type SessionStore,
  type StepRuntime,
} from "#execution/core/step-session.js";
import { createPresentedRuntimeActionRequestFromToolCall } from "#execution/tool-port/action-presentation.js";
import {
  executeCalls,
  raceAbort,
  type ExecutableCall,
} from "#execution/tool-port/call-executor.js";
import { scheduleBatchIfConfigured } from "#execution/tool-port/tool-scheduling.js";
import {
  finalizeToolResultMessages,
  toolOutputScope,
} from "#execution/tool-port/project-tool-output.js";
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
import { cancel, setNextState } from "#harness/session-machine/transitions.js";
import type { StepResult } from "#harness/types.js";
import { activeTurnIdOf } from "#protocol/session-projection.js";
import type { CallRow } from "#protocol/session-projection/tables.js";
import { earliestWakeAt, isRunnableContinuation } from "#kernel/continuation.js";
import { nextTaskHold } from "#kernel/session-state.js";
import { dueContinuations } from "#kernel/wait.js";
import { DefinitionFailedError } from "#shared/definition-error.js";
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
import type { JsonValue } from "#shared/json.js";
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
  const workingTaskIds = workingTaskIdsOf(runtime, store);
  const history = session.history;
  let baseCtx: HarnessObserverContext | undefined;
  const contextOf = (): HarnessObserverContext =>
    (baseCtx ??= harnessObserverContext(runtime.ctx, {
      finalReplyOnly: runtime.finalReplyOnly,
      history: input.turnInput === undefined ? history : [...history, ...input.turnInput],
      outputSchema: session.outputSchema,
      session,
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

  const saveNextState = (patch: {
    readonly lastReason?: "call";
    readonly steps?: number;
    readonly tags?: Readonly<Record<string, string>>;
  }) =>
    store.apply(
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

  const failHarness = (msg: string, code = "HARNESS_FAILED") =>
    failTurn(runtime, store, new Error(msg), code);

  if (action.fail !== undefined) {
    const f = action.fail;
    return typeof f === "string"
      ? failHarness(f)
      : failHarness(f.message, f.code ?? "HARNESS_FAILED");
  }

  if (action.cancel !== undefined) {
    commitNextInput(store, input);
    const view = store.view();
    const cancelled = cancel(view, { cause: { policy: action.cancel } });
    const authorization =
      runtime.hostPorts.auth?.authorization ?? hostOf(runtime.ctx).auth?.authorization;
    await authorization?.settleEndingSignIns(
      runtime.ctx,
      store.session().sessionId,
      view.projection.view,
      cancelled.events,
    );
    await store.apply(cancelled);
    const { outputSchema: _clearedSchema, ...settledSession } = store.session();
    store.setSession(settledSession);
    return { outcome: { kind: "idle" }, session: settledSession };
  }

  if (action.wait !== undefined) {
    if (!workingTaskIds.length) {
      return failHarness(
        'Harness "next" returned `{ wait: "tasks" }` with no running background tasks.',
      );
    }
    commitNextInput(store, input);
    await saveNextState({});
    if (turnId !== undefined) {
      const cur = store.session();
      store.setSession({
        ...cur,
        state: nextTaskHold.write(cur.state, { taskIds: workingTaskIds, turnId }),
      });
    }
    const detachedConts = dueContinuations(
      inspectContinuations(runtime, store, turnId).filter((c) => c.detached === true),
      runtime.config.now?.() ?? Date.now(),
    );
    if (detachedConts.some(isRunnableContinuation)) {
      return { outcome: { kind: "continue" }, session: store.session() };
    }
    const wakeAt = earliestWakeAt(detachedConts);
    return {
      outcome: {
        kind: "waiting",
        hold: { kind: "tasks", taskIds: workingTaskIds },
        ...(wakeAt !== undefined && { wakeAt }),
      },
      session: store.session(),
    };
  }

  if (action.settle !== undefined) {
    commitNextInput(store, input);
    const s = action.settle;
    const structuredOutput = typeof s === "string" ? undefined : s.value;
    const text = typeof s === "string" ? s : s.text;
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
    action.call !== undefined ||
    (action.model !== undefined &&
      !(action.model === true && (await defaultAction()).model === true) &&
      (action.model !== true || incremented.size > 0));
  const nextSteps = countsAsHarnessStep ? currentState.steps + 1 : currentState.steps;
  if (countsAsHarnessStep && nextSteps > MAX_HARNESS_NEXT_STEPS) {
    return failHarness(
      `Harness "next" exceeded the maximum of ${MAX_HARNESS_NEXT_STEPS} loop steps in one turn.`,
      "HARNESS_LOOP_LIMIT",
    );
  }

  if (action.model !== undefined) {
    const appended = harnessMessage(action.model === true ? undefined : action.model.message);
    if (
      nextLayers.length ||
      incremented.size ||
      countsAsHarnessStep ||
      currentState.lastReason !== undefined
    ) {
      await saveNextState({ steps: nextSteps });
    }
    if (input.runModel && input.turnInput?.length) return await input.runModel(appended);
    commitNextInput(store, input);
    if (appended) store.setSession(changeHistory(store.session(), { append: [appended] }));
    return input.runModel
      ? await input.runModel()
      : { outcome: { kind: "continue" }, session: store.session() };
  }

  commitNextInput(store, input);
  return await executeHarnessCalls(runtime, store, action.call, {
    abortSignal: input.abortSignal ?? runtime.config.abortSignal,
    failHarness,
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
    readonly failHarness: (msg: string) => Promise<StepResult>;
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
  const { failHarness } = options;
  if (!requested.length)
    return failHarness('Harness "next" returned `{ call: [] }` with no tool calls.');
  const overBudget = await enforceBudget(runtime, store, store.session().history);
  if (overBudget !== undefined) return overBudget;
  const preparedCall = await prepareModelCall(runtime, store, {
    clientContext: undefined,
    messages: [...store.session().history],
  });
  if ("failed" in preparedCall) return preparedCall.failed;

  const event = store.position();
  const { turnId } = event;
  const catalog = stepCatalogFromTable(
    await preparedCall.draft.tools(),
    store.session().rootSessionId !== undefined,
  );
  const nextTags: Record<string, string> = { ...options.tags };
  const toolCalls: TypedToolCall<ToolSet>[] = [];
  for (const [index, entry] of requested.entries()) {
    const rawCall = { input: entry.input ?? {}, toolName: entry.tool };
    const isAdvertisedRoute =
      catalog.advertised.has(entry.tool) && catalog.routes?.has(entry.tool) === true;
    const callableDefinition = isAdvertisedRoute ? undefined : catalog.callable.get(entry.tool);
    const resolved =
      catalog.resolve(rawCall) ??
      (callableDefinition !== undefined
        ? { call: rawCall, definition: callableDefinition }
        : undefined);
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

  const executableCalls: readonly ExecutableCall[] = toolCalls.map(
    ({ input, toolCallId: callId, toolName }) => ({ callId, input, toolName }),
  );
  let schedule: Awaited<ReturnType<typeof scheduleBatchIfConfigured>>;
  try {
    const scheduled = scheduleBatchIfConfigured(runtime.config.harness, store, executableCalls);
    schedule =
      options.abortSignal === undefined
        ? await scheduled
        : await raceAbort(scheduled, options.abortSignal);
  } catch (error) {
    if (!(error instanceof DefinitionFailedError)) throw error;
    return failTurn(runtime, store, error, "REACTION_FAILED");
  }

  await store.publish(
    requestCalls(
      toolCalls.map((toolCall) => {
        const { action, hidden, presentationLabel } =
          createPresentedRuntimeActionRequestFromToolCall({
            toolCall,
            tools: catalog,
          });
        return {
          action,
          hidden,
          label: presentationLabel,
          owner: { turnId },
        };
      }),
    ),
  );

  const { asks, clearances, continuations, denied, settled, signIns } = await executeCalls(
    executableCalls,
    {
      abortSignal: options.abortSignal,
      approvalMemory: resolveHitlHandlers(runtime.config)?.humanInputContext(store).approvalMemory,
      beforeToolStart: async () => {
        await runtime.config.checkpoint?.(store.session());
      },
      continuations: runtime.config.continuations,
      ctx: runtime.ctx,
      event: { sequence: event.sequence, stepIndex: event.stepIndex, turnId },
      messages: store.session().history,
      mode: "evaluate",
      publish: store.publish,
      ...(schedule !== undefined && { schedule }),
      tools: catalog,
    },
  );
  const parts = [...settled, ...denied].map(({ part }) => part);
  const assistantMessage: ModelMessage = { content: [...toolCalls], role: "assistant" };
  const rawResponseMessages: ModelMessage[] = parts.length
    ? [assistantMessage, { content: parts, role: "tool" }]
    : [assistantMessage];
  const responseMessages = await finalizeToolResultMessages(
    rawResponseMessages,
    toolOutputScope(runtime, store),
    catalog,
  );

  await options.saveNextState({ lastReason: "call", steps: options.nextSteps, tags: nextTags });
  const endsTurn = await callsEndTurn(
    settled.map(({ part }) => ({
      failed: isToolResultError(part.output),
      output: part.output.type === "json" ? part.output.value : part.output,
      toolCallId: part.toolCallId,
      toolName: part.toolName,
    })),
    endsTurnTools(catalog, true),
  );

  if (asks.length || continuations.length || signIns.length) {
    return await parkOrDispatchBatch(
      runtime,
      store,
      {
        ...(endsTurn && { endsTurn: true as const }),
        event: { sequence: event.sequence, stepIndex: event.stepIndex, turnId },
        messages: responseMessages,
        tools: catalog,
      },
      {
        asks,
        clearances,
        continuations,
        signIns,
      },
    );
  }

  store.setSession(changeHistory(store.session(), { append: responseMessages }));
  return endsTurn
    ? await options.settle({ stepOutput: null })
    : { outcome: { kind: "continue" }, session: store.session() };
}

const OUTCOME_STATUS: Readonly<Record<string, HarnessNextCall["status"]>> = {
  abandoned: "cancelled",
  completed: "completed",
  interrupted: "cancelled",
  rejected: "denied",
};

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
            status: (row.outcome !== undefined && OUTCOME_STATUS[row.outcome]) || "failed",
            tag: Object.hasOwn(tags, row.callId) ? tags[row.callId] : undefined,
            tool: row.capability.name,
          }),
        ],
  );
}

class InvalidHarnessActionError extends Error {}

const ACTION_KEYS = ["model", "call", "settle", "fail", "cancel", "wait"] as const;

function validateAction(action: unknown): HarnessAction {
  if (!isObject(action)) {
    throw new InvalidHarnessActionError(
      'Harness "next" must return an action object (model, call, settle, fail, cancel, or wait).',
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
            : key === "cancel"
              ? typeof v === "string"
              : v === "tasks";
  if (!ok)
    throw new InvalidHarnessActionError(`Harness "next" returned an invalid \`${key}\` action.`);
  return action as HarnessAction;
}
