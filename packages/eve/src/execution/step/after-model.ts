import { coreHost } from "#context/core-host.js";
import { decideAfterModel } from "#kernel/after-model.js";
import { changeHistory } from "#harness/session-machine/history.js";
import type { ModelMessage, ToolSet, TypedToolCall } from "ai";

import type { StepResult } from "#harness/types.js";
import { FINAL_OUTPUT_BESIDE_PENDING_CALLS } from "#harness/final-output.js";
import { REPLY_TOOL_NAME } from "#protocol/reply-tool.js";
import { resolveAssistantStepText } from "#harness/messages.js";
import type { HarnessStepResult } from "#execution/model-port/step-hooks.js";
import {
  appendMissingToolResultMessages,
  extractToolResultCallIds,
} from "#execution/model-port/call/response.js";
import type { ModelResponse } from "#execution/model-port/call/run.js";
import type { EndsTurnTools } from "#execution/model-port/call/tools.js";
import type { JsonValue } from "#shared/json.js";
import {
  failTurnForEffect,
  hasQueuedTurnInput,
  type SessionStore,
  type StepRuntime,
} from "#execution/core/step-session.js";
import { complete, fail } from "#harness/session-machine/transitions.js";
import { type ToolResultPart, withResult } from "#harness/session-machine/suspended-steps.js";
import { clearTurnClientContextState } from "#harness/turn-client-context.js";
import {
  createToolResultMessagePartFromToolError,
  isToolResultError,
  type ToolCallError,
} from "#harness/action-result-helpers.js";
import { parkBatch } from "#execution/hitl/intake.js";
import {
  getInvalidToolCallInputError,
  isInvalidToolCall,
} from "#execution/tool-port/tool-call-input-errors.js";
import { runNextStage } from "#execution/core/harness-next.js";
import { withPromptMeasurement } from "#execution/compaction/engine.js";
import { createLogger } from "#context/logging.js";

const log = /*#__PURE__*/ createLogger("harness.tool-loop");

function getInvalidToolCallInputErrors(input: {
  readonly toolCalls: readonly TypedToolCall<ToolSet>[];
}): readonly ToolCallError[] {
  const errors: ToolCallError[] = [];

  for (const toolCall of input.toolCalls) {
    if (toolCall.toolName === REPLY_TOOL_NAME) {
      continue;
    }

    const toolError = getInvalidToolCallInputError({ toolCall });
    if (toolError !== undefined) {
      errors.push(toolError);
    }
  }

  return errors;
}

export async function handleStepResult(
  runtime: StepRuntime,
  store: SessionStore,
  input: ModelResponse,
): Promise<StepResult> {
  const { promptMessages, result } = input;

  const stepOutput = resolveAssistantStepText(result.response.messages, result.text);
  const invalidInputToolErrors = getInvalidToolCallInputErrors({
    toolCalls: result.toolCalls as TypedToolCall<ToolSet>[],
  });
  const rawResponseMessages = appendMissingToolResultMessages({
    append: invalidInputToolErrors.map((toolError) =>
      createToolResultMessagePartFromToolError(toolError),
    ),
    responseMessages: result.response.messages,
  });

  const providerExecutedOutcomeIds = new Set<string>();
  for (const part of [...(result.content ?? []), ...(result.toolResults ?? [])]) {
    if (
      (part.type === "tool-result" || part.type === "tool-error") &&
      part.providerExecuted === true
    ) {
      providerExecutedOutcomeIds.add(part.toolCallId);
    }
  }
  const normalizeHistory =
    providerExecutedOutcomeIds.size > 0 ? coreHost().normalizeProviderToolHistory : undefined;
  const normalizedProviderHistory =
    normalizeHistory !== undefined
      ? normalizeHistory({
          messages: rawResponseMessages,
          profile: input.profile,
          providerExecutedOutcomeIds,
        })
      : { messages: rawResponseMessages, outcomeEndsResponse: false };
  const responseMessages = await runtime.hostPorts.attachments.stageToolResultMedia(
    normalizedProviderHistory.messages,
    runtime.ctx,
  );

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

  const approvalRequests = result.approvalRequests ?? [];
  const promotedTasks = result.promotedTasks ?? [];
  const continuations = result.continuations ?? [];
  const workflow = result.workflow ?? [];
  const signIns = result.signIns ?? [];

  if (
    workflow.length > 0 ||
    promotedTasks.length > 0 ||
    continuations.length > 0 ||
    approvalRequests.length > 0 ||
    signIns.length > 0
  ) {
    const endsTurn =
      !normalizedProviderHistory.outcomeEndsResponse &&
      (await stepEndsTurn(result, responseMessages, input.endsTurnTools));
    return await parkBatch(
      runtime,
      store,
      {
        ...(endsTurn && { endsTurn: true as const }),
        ...(result.excludedTools !== undefined && { excludedTools: result.excludedTools }),
        event: store.position(),
        extendHistory: promptMessages,
        messages: answerCallsThatWontRun(responseMessages, result),
        tools: input.catalog,
      },
      {
        asks: approvalRequests,
        clearances: result.policyApprovals,
        continuations,
        promoted: promotedTasks,
        signIns,
        workflowCalls: workflow.map(({ callId, input, toolName }) => ({
          input,
          toolCallId: callId,
          toolName,
        })),
      },
    );
  }

  const finalOutput =
    store.session().outputSchema === undefined ? undefined : extractFinalOutput(result);
  const workingTasks = runtime.config.backgroundTasks?.workingTaskIds(store.session()) ?? [];
  const calledFinalOutput = finalOutput !== undefined;
  const endsTurn = await stepEndsTurn(result, responseMessages, input.endsTurnTools);
  const rejectOutput = calledFinalOutput && workingTasks.length > 0;
  const responseTail: readonly ModelMessage[] = rejectOutput
    ? rejectFinalOutput(
        responseMessages,
        result,
        runtime.config.backgroundTasks?.workingError(workingTasks) ??
          `Cannot give final reply while tasks are still working: ${workingTasks.join(", ")}.`,
      )
    : responseMessages;
  const hasOutputSchema = store.session().outputSchema !== undefined;
  const decision = decideAfterModel({
    calledFinalOutput,
    endsTurn,
    hasQueuedTurnInput: hasQueuedTurnInput(store.view()),
    lastResponseRoleIsTool: responseTail.at(-1)?.role === "tool",
    outcomeEndsResponse: normalizedProviderHistory.outcomeEndsResponse,
    workingTaskIds: workingTasks,
  });
  const historyTail: readonly ModelMessage[] =
    decision.kind === "settle_turn" && decision.deliverFinalOutput
      ? [{ content: JSON.stringify(finalOutput), role: "assistant" }]
      : responseTail;
  store.setSession(changeHistory(store.session(), { extend: [...promptMessages, ...historyTail] }));

  return await runNextStage(runtime, store, {
    defaultAction: () => {
      if (decision.kind === "continue") return { model: true };
      if (decision.kind === "hold_tasks") return { wait: "tasks" };
      return { settle: { ...(stepOutput !== null && !endsTurn && { text: stepOutput }) } };
    },
    lastStep: () => ({
      deliveredFinalOutput: decision.kind === "settle_turn" && decision.deliverFinalOutput,
      endedTurn: endsTurn,
      finishReason: result.finishReason,
      hasOutputSchema,
      text: result.text ?? "",
      toolCalls: ((result.toolCalls ?? []) as TypedToolCall<ToolSet>[]).map((call) => ({
        input: call.input,
        tool: call.toolName,
      })),
    }),
    modelResult: result,
    modelTextEmitted: !endsTurn && stepOutput !== null && stepOutput.length > 0,
    reason: "model",
    settle: (settled) => settleTurn(runtime, store, settled),
    ...(input.snapshot !== undefined && { snapshot: input.snapshot }),
  });
}

function answerCallsThatWontRun(
  messages: readonly ModelMessage[],
  result: HarnessStepResult,
): ModelMessage[] {
  const answered = extractToolResultCallIds(messages);
  const finalOutputs = ((result.toolCalls ?? []) as TypedToolCall<ToolSet>[]).filter(
    (call) => call.toolName === REPLY_TOOL_NAME,
  );
  const answers: ToolResultPart[] = finalOutputs.map((call) => ({
    output: { type: "error-text" as const, value: FINAL_OUTPUT_BESIDE_PENDING_CALLS },
    toolCallId: call.toolCallId,
    toolName: call.toolName,
    type: "tool-result" as const,
  }));
  return answers
    .filter((part) => !answered.has(part.toolCallId))
    .reduce<ModelMessage[]>((next, part) => withResult(next, part), [...messages]);
}

async function stepEndsTurn(
  result: HarnessStepResult,
  responseMessages: readonly ModelMessage[],
  endsTurnTools: EndsTurnTools,
): Promise<boolean> {
  const toolCalls = result.toolCalls ?? [];
  if (toolCalls.length === 0) return false;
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

function rejectFinalOutput(
  responseMessages: readonly ModelMessage[],
  result: HarnessStepResult,
  message: string,
): ModelMessage[] {
  const call = (result.toolCalls ?? []).find((toolCall) => toolCall.toolName === REPLY_TOOL_NAME);
  if (call === undefined) return [...responseMessages];
  const rejection: ToolResultPart = {
    output: {
      type: "error-text",
      value: message,
    },
    toolCallId: call.toolCallId,
    toolName: REPLY_TOOL_NAME,
    type: "tool-result",
  };
  return [...responseMessages, { content: [rejection], role: "tool" }];
}

const OUTPUT_SCHEMA_NOT_FULFILLED = {
  code: "OUTPUT_SCHEMA_NOT_FULFILLED",
  message: "The agent could not produce a result matching the requested schema.",
} as const;

function extractFinalOutput(result: HarnessStepResult): JsonValue | undefined {
  return (result.toolCalls ?? []).find(
    (call) => call.toolName === REPLY_TOOL_NAME && !isInvalidToolCall(call),
  )?.input as JsonValue | undefined;
}

export async function settleTurn(
  runtime: StepRuntime,
  store: SessionStore,
  input: {
    readonly result?: HarnessStepResult;
    readonly stepOutput: string | null;
  },
): Promise<StepResult> {
  const { result, stepOutput } = input;
  const hookFailure = await failTurnForEffect(runtime, store);
  if (hookFailure !== undefined) return hookFailure;
  const schema = store.session().outputSchema;
  store.setSession(clearTurnClientContextState(store.session()));

  if (schema === undefined) {
    await store.apply(complete(store.view()), store.session().history);
    return {
      outcome: { kind: "settled", turn: { output: stepOutput ?? "" } },
      session: store.session(),
    };
  }

  const structured = result === undefined ? undefined : extractFinalOutput(result);
  if (structured === undefined) {
    store.setSession({ ...store.session(), outputSchema: undefined });
    await store.apply(fail(store.view(), OUTPUT_SCHEMA_NOT_FULFILLED));
    return {
      outcome: {
        kind: "settled",
        turn: { isError: true, output: OUTPUT_SCHEMA_NOT_FULFILLED.message },
      },
      session: store.session(),
    };
  }

  store.setSession({ ...store.session(), outputSchema: undefined });
  await store.apply(complete(store.view()), store.session().history);
  return { outcome: { kind: "settled", turn: { output: structured } }, session: store.session() };
}
