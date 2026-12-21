import { decideAfterModel } from "#kernel/after-model.js";
import { changeHistory } from "#harness/session-machine/history.js";
import type { ModelMessage, ToolSet, TypedToolCall } from "ai";

import type { StepResult } from "#harness/types.js";
import { resolveAssistantStepText } from "#harness/messages.js";
import type { HarnessStepResult } from "#execution/model-port/step-hooks.js";
import { appendMissingToolResultMessages } from "#execution/model-port/call/response.js";
import type { ModelResponse } from "#execution/model-port/call/run.js";
import type { EndsTurnTools } from "#execution/model-port/call/tools.js";
import { definedFields } from "#shared/objects.js";
import type { JsonValue } from "#shared/json.js";
import {
  failTurnForEffect,
  hasQueuedTurnInput,
  workingTaskIdsOf,
  type SessionStore,
  type StepRuntime,
} from "#execution/core/step-session.js";
import { complete, fail, saveContinuations } from "#harness/session-machine/transitions.js";
import type { ToolResultPart } from "#harness/session-machine/suspended-steps.js";
import { clearTurnClientContextState } from "#harness/turn-client-context.js";
import {
  createToolResultMessagePartFromToolError,
  isToolResultError,
} from "#harness/action-result-helpers.js";
import { parkOrDispatchBatch } from "#execution/core/hitl-handlers.js";
import {
  getInvalidToolCallInputError,
  isInvalidToolCall,
} from "#execution/tool-port/tool-call-input-errors.js";
import {
  finalizeToolResultMessages,
  toolOutputScope,
} from "#execution/tool-port/project-tool-output.js";
import { runNextStage } from "#execution/core/harness-next.js";
import { OUTPUT_SCHEMA_NOT_FULFILLED } from "#execution/core/structured-output-harness.js";
import { withPromptMeasurement } from "#execution/compaction/engine.js";
import { createLogger } from "#context/logging.js";
import { REPLY_TOOL_NAME } from "#protocol/reply-tool.js";
import { toErrorMessage } from "#shared/errors.js";
import type { HarnessLastStep } from "#shared/harness-definition.js";

const log = /*#__PURE__*/ createLogger("harness.tool-loop");

export async function handleStepResult(
  runtime: StepRuntime,
  store: SessionStore,
  input: ModelResponse,
): Promise<StepResult> {
  const { promptMessages, result } = input;

  const stepOutput = resolveAssistantStepText(result.response.messages, result.text);
  const invalidInputToolErrors = (result.toolCalls as TypedToolCall<ToolSet>[]).flatMap(
    (toolCall) => {
      const toolError = getInvalidToolCallInputError({ toolCall });
      return toolError === undefined ? [] : [toolError];
    },
  );
  const rawResponseMessages = appendMissingToolResultMessages({
    append: invalidInputToolErrors.map(createToolResultMessagePartFromToolError),
    responseMessages: result.response.messages,
  });

  const providerExecutedOutcomes = new Map<string, string>();
  for (const part of [...(result.content ?? []), ...(result.toolResults ?? [])]) {
    if (
      (part.type === "tool-result" || part.type === "tool-error") &&
      part.providerExecuted === true
    ) {
      providerExecutedOutcomes.set(part.toolCallId, part.toolName);
    }
  }
  const normalizeHistory =
    providerExecutedOutcomes.size > 0
      ? runtime.hostPorts.provider.normalizeProviderToolHistory
      : undefined;
  const normalizedProviderHistory =
    normalizeHistory !== undefined
      ? normalizeHistory({
          messages: rawResponseMessages,
          profile: input.profile,
          providerExecutedOutcomeIds: new Set(providerExecutedOutcomes.keys()),
        })
      : { messages: rawResponseMessages, outcomeEndsResponse: false };
  const responseMessages = await finalizeToolResultMessages(
    normalizedProviderHistory.messages,
    toolOutputScope(runtime, store),
    input.catalog,
  );

  const isProviderWebSearch = (toolName: string): boolean => {
    const definition = input.catalog.get?.(toolName);
    return definition !== undefined
      ? definition.behavior?.handling?.kind === "provider-tool"
      : toolName === "web_search";
  };

  const hasProviderWebSearch =
    (result.toolCalls ?? []).some(
      (call) => call.providerExecuted === true && isProviderWebSearch(call.toolName),
    ) || [...providerExecutedOutcomes.values()].some(isProviderWebSearch);

  if (!hasProviderWebSearch) {
    store.setSession({
      ...store.session(),
      compaction: withPromptMeasurement(store.session().compaction, {
        promptMessages,
        inputTokens: result.usage?.inputTokens,
        modelId: input.modelId,
        promptMessageCount: input.durableModelPromptMessageCount,
        requestEnvelopeTokens: input.requestEnvelopeTokens,
      }),
    });
  }

  const {
    approvalRequests = [],
    continuations = [],
    excludedTools,
    policyApprovals,
    signIns = [],
    workflow = [],
  } = result;

  const detached = continuations.filter((e) => e.detached);
  if (detached.length) await store.apply(saveContinuations(store.view(), detached));
  const fgContinuations = detached.length
    ? continuations.filter((e) => !e.detached)
    : continuations;

  if (workflow.length || fgContinuations.length || approvalRequests.length || signIns.length) {
    const endsTurn =
      workflow.length === 0 &&
      !normalizedProviderHistory.outcomeEndsResponse &&
      (await stepEndsTurn(result, stepToolOutputs(result, responseMessages), input.endsTurnTools));
    return await parkOrDispatchBatch(
      runtime,
      store,
      {
        ...(endsTurn && { endsTurn: true as const }),
        ...(excludedTools !== undefined && { excludedTools }),
        event: store.position(),
        extendHistory: promptMessages,
        messages: responseMessages,
        tools: input.catalog,
      },
      {
        asks: approvalRequests,
        clearances: policyApprovals,
        continuations: fgContinuations,
        signIns,
        workflowCalls: workflow.map(({ callId, input: callInput, toolName }) => ({
          input: callInput,
          toolCallId: callId,
          toolName,
        })),
      },
    );
  }

  const workingTasks = workingTaskIdsOf(runtime, store);
  const toolOutputs = stepToolOutputs(result, responseMessages);
  const endsTurn = await stepEndsTurn(result, toolOutputs, input.endsTurnTools);
  const decision = decideAfterModel({
    endsTurn,
    hasQueuedTurnInput: hasQueuedTurnInput(store.view()),
    lastResponseRoleIsTool: responseMessages.at(-1)?.role === "tool",
    outcomeEndsResponse: normalizedProviderHistory.outcomeEndsResponse,
    workingTaskIds: workingTasks,
  });
  store.setSession(
    changeHistory(store.session(), { extend: [...promptMessages, ...responseMessages] }),
  );

  const structuredReplyValue =
    store.session().outputSchema !== undefined && endsTurn
      ? completedReplyValue(result, toolOutputs)
      : undefined;

  return await runNextStage(runtime, store, {
    defaultAction: () =>
      decision.kind === "continue"
        ? { model: true }
        : decision.kind === "hold_tasks"
          ? { wait: "tasks" }
          : structuredReplyValue !== undefined
            ? { settle: { value: structuredReplyValue } }
            : { settle: { ...(stepOutput !== null && !endsTurn && { text: stepOutput }) } },
    lastStep: () =>
      buildLastStep(result, endsTurn, invalidInputToolErrors, providerExecutedOutcomes),
    modelResult: result,
    modelTextEmitted: !endsTurn && stepOutput !== null && stepOutput.length > 0,
    reason: "model",
    settle: (settled) => settleTurn(runtime, store, settled),
  });
}

function stepToolOutputs(result: HarnessStepResult, responseMessages: readonly ModelMessage[]) {
  const outputs = new Map<string, ToolResultPart["output"]>();
  for (const message of responseMessages) {
    if (message.role !== "tool") continue;
    for (const part of message.content) {
      if (part.type === "tool-result") outputs.set(part.toolCallId, part.output);
    }
  }
  const executeOutputs = new Map(
    (result.toolResults ?? []).map((toolResult) => [toolResult.toolCallId, toolResult.output]),
  );
  return { executeOutputs, outputs };
}

function completedReplyValue(
  result: HarnessStepResult,
  { executeOutputs, outputs }: ReturnType<typeof stepToolOutputs>,
): JsonValue | undefined {
  for (const call of [...((result.toolCalls ?? []) as TypedToolCall<ToolSet>[])].reverse()) {
    if (call.toolName !== REPLY_TOOL_NAME) continue;
    const output = outputs.get(call.toolCallId);
    if (output === undefined || isToolResultError(output)) continue;
    if (executeOutputs.has(call.toolCallId))
      return executeOutputs.get(call.toolCallId) as JsonValue;
    if (output.type === "json") return output.value as JsonValue;
  }
  return undefined;
}

function buildLastStep(
  result: HarnessStepResult,
  endedTurn: boolean,
  invalidErrors: readonly {
    readonly error: unknown;
    readonly toolCallId: string;
    readonly toolName: string;
  }[],
  providerOutcomes: ReadonlyMap<string, string>,
): HarnessLastStep {
  const calls = (result.toolCalls ?? []) as TypedToolCall<ToolSet>[];
  const invalid = new Map<string, NonNullable<HarnessLastStep["invalidToolCalls"]>[number]>();
  const provider = new Map<
    string,
    NonNullable<HarnessLastStep["providerExecutedToolCalls"]>[number]
  >([...providerOutcomes].map(([callId, toolName]) => [callId, { callId, toolName }]));
  const toolCalls = calls.map((c) => {
    const callId = c.toolCallId;
    const toolName = c.toolName;
    if (isInvalidToolCall(c)) {
      invalid.set(callId, {
        callId,
        ...("error" in c && c.error !== undefined && { error: toErrorMessage(c.error) }),
        toolName,
      });
    }
    if (c.providerExecuted) provider.set(callId, { callId, toolName });
    return { callId, input: c.input, tool: toolName };
  });
  for (const { error, toolCallId: callId, toolName } of invalidErrors) {
    if (!invalid.has(callId))
      invalid.set(callId, { callId, error: toErrorMessage(error), toolName });
  }
  const u = result.usage;
  const usage =
    u &&
    definedFields({
      cacheReadTokens: u.inputTokenDetails?.cacheReadTokens,
      cacheWriteTokens: u.inputTokenDetails?.cacheWriteTokens,
      inputTokens: u.inputTokens,
      outputTokens: u.outputTokens,
      reasoningTokens: u.outputTokenDetails?.reasoningTokens,
    });
  return definedFields<HarnessLastStep>({
    endedTurn,
    finishReason: result.finishReason,
    invalidToolCalls: invalid.size ? [...invalid.values()] : undefined,
    providerExecutedToolCalls: provider.size ? [...provider.values()] : undefined,
    text: result.text ?? "",
    toolCalls,
    usage: usage && Object.keys(usage).length ? usage : undefined,
  });
}

async function stepEndsTurn(
  result: HarnessStepResult,
  { executeOutputs, outputs }: ReturnType<typeof stepToolOutputs>,
  endsTurnTools: EndsTurnTools,
): Promise<boolean> {
  const toolCalls = result.toolCalls ?? [];
  if (toolCalls.length === 0) return false;
  return await callsEndTurn(
    toolCalls.map((toolCall) => {
      const output = outputs.get(toolCall.toolCallId);
      return {
        failed: output === undefined || isToolResultError(output),
        output: executeOutputs.get(toolCall.toolCallId),
        toolCallId: toolCall.toolCallId,
        toolName: toolCall.toolName,
      };
    }),
    endsTurnTools,
  );
}

export interface EndingCall {
  readonly toolCallId: string;
  readonly toolName: string;
  readonly failed: boolean;
  readonly output: unknown;
}

export async function callsEndTurn(
  calls: readonly EndingCall[],
  endsTurnTools: EndsTurnTools,
): Promise<boolean> {
  let ends = false;
  for (const call of calls) {
    const endsTurn = endsTurnTools.get(call.toolName);
    if (endsTurn === undefined || call.failed) continue;
    if (typeof endsTurn !== "function" || (await callEndsTurn(endsTurn, call.output, call))) {
      ends = true;
    }
  }
  return ends;
}

async function callEndsTurn(
  endsTurn: (output: unknown) => boolean | Promise<boolean>,
  output: unknown,
  toolCall: { readonly toolCallId: string; readonly toolName: string },
): Promise<boolean> {
  try {
    return (await endsTurn(output)) === true;
  } catch (error) {
    log.warn("endsTurn threw; continuing the turn", {
      callId: toolCall.toolCallId,
      error,
      toolName: toolCall.toolName,
    });
    return false;
  }
}

export async function settleTurn(
  runtime: StepRuntime,
  store: SessionStore,
  input: {
    readonly result?: HarnessStepResult;
    readonly stepOutput: string | null;
    readonly structuredOutput?: JsonValue;
  },
): Promise<StepResult> {
  const { stepOutput, structuredOutput } = input;
  const hookFailure = await failTurnForEffect(runtime, store);
  if (hookFailure !== undefined) return hookFailure;
  const schema = store.session().outputSchema;
  const cleared = clearTurnClientContextState(store.session());
  store.setSession(
    cleared.outputSchema === undefined ? cleared : { ...cleared, outputSchema: undefined },
  );
  if (schema !== undefined && structuredOutput === undefined) {
    await store.apply(fail(store.view(), OUTPUT_SCHEMA_NOT_FULFILLED));
    return {
      outcome: {
        kind: "settled",
        turn: { isError: true, output: OUTPUT_SCHEMA_NOT_FULFILLED.message },
      },
      session: store.session(),
    };
  }
  await store.apply(complete(store.view()), store.session().history);
  return {
    outcome: {
      kind: "settled",
      turn: { output: structuredOutput !== undefined ? structuredOutput : (stepOutput ?? "") },
    },
    session: store.session(),
  };
}
