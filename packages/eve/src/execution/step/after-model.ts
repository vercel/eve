import { decideAfterModel } from "#kernel/after-model.js";
import { changeHistory } from "#harness/session-machine/history.js";
import { coreAttachments } from "#execution/core-host.js";
import type { ModelMessage, ToolSet, TypedToolCall, TypedToolError } from "ai";

import type { StepResult } from "#harness/types.js";
import { FINAL_OUTPUT_BESIDE_PENDING_CALLS } from "#harness/final-output.js";
import { REPLY_TOOL_NAME } from "#protocol/reply-tool.js";
import { FINAL_OUTPUT_MISSING } from "#harness/final-output.js";
import {
  anchorToTurn,
  createFrameworkUserMessage,
  resolveAssistantStepText,
} from "#harness/messages.js";
import { activeTurnId } from "#harness/session-machine/view.js";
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
} from "#execution/step-session.js";
import {
  complete,
  fail,
  recordMissingFinalOutputRetry,
} from "#harness/session-machine/transitions.js";
import { type ToolResultPart, withResult } from "#harness/session-machine/suspended-steps.js";
import { clearTurnClientContextState } from "#harness/turn-client-context.js";
import {
  createToolResultMessagePartFromToolError,
  isToolResultError,
} from "#harness/action-result-helpers.js";
import { parkBatch } from "#execution/hitl/intake.js";
import {
  getInvalidToolCallInputError,
  isInvalidToolCall,
} from "#execution/tool-port/tool-call-input-errors.js";
import { normalizeProviderToolHistory } from "#shared/provider-tool-history.js";
import { withPromptMeasurement } from "#execution/compaction/engine.js";
import { createLogger } from "#internal/logging.js";

const log = createLogger("harness.tool-loop");

function getInvalidToolCallInputErrors(input: {
  readonly toolCalls: readonly TypedToolCall<ToolSet>[];
}): readonly TypedToolError<ToolSet>[] {
  const errors: TypedToolError<ToolSet>[] = [];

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
  const normalizedProviderHistory = normalizeProviderToolHistory({
    messages: rawResponseMessages,
    profile: input.profile,
    providerExecutedOutcomeIds,
  });
  const responseMessages = await coreAttachments().stageToolResultMedia(
    normalizedProviderHistory.messages,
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
  const workingTasks = runtime.hostPorts.backgroundTasks.workingTaskIds(store.session());
  const calledFinalOutput = finalOutput !== undefined;
  const endsTurn = await stepEndsTurn(result, responseMessages, input.endsTurnTools);
  const rejectOutput = calledFinalOutput && workingTasks.length > 0;
  const responseTail: readonly ModelMessage[] = rejectOutput
    ? rejectFinalOutput(runtime, responseMessages, result, workingTasks)
    : responseMessages;
  const hasOutputSchema = store.session().outputSchema !== undefined;
  const turnId = activeTurnId(store.position());
  const retryRecord = store.view().turn.missingFinalOutputRetries;
  const decision = decideAfterModel({
    calledFinalOutput,
    endsTurn,
    finishReason: result.finishReason,
    hasOutputSchema,
    hasQueuedTurnInput: hasQueuedTurnInput(store.view()),
    hasSuspendedWork: false,
    lastResponseRoleIsTool: responseTail.at(-1)?.role === "tool",
    missingFinalOutputRetries: retryRecord?.turnId === turnId ? retryRecord.count : 0,
    outcomeEndsResponse: normalizedProviderHistory.outcomeEndsResponse,
    trailingLengthContinuations: countTrailingLengthContinuations([
      ...promptMessages,
      ...responseTail,
    ]),
    workingTaskIds: workingTasks,
  });
  const historyTail: readonly ModelMessage[] =
    decision.kind === "settle_turn" && decision.deliverFinalOutput
      ? [{ content: JSON.stringify(finalOutput), role: "assistant" }]
      : responseTail;
  store.setSession(changeHistory(store.session(), { extend: [...promptMessages, ...historyTail] }));

  if (decision.kind === "continue") {
    if (decision.retry === "length") {
      const updated = store.session();
      store.setSession(
        changeHistory(updated, {
          extend: [
            ...updated.history,
            createFrameworkUserMessage("execution.retry", LENGTH_CONTINUATION_PROMPT),
          ],
        }),
      );
    } else if (decision.retry === "missing_final_output") {
      await store.apply(recordMissingFinalOutputRetry(store.view(), turnId));
      store.setSession(
        changeHistory(store.session(), {
          append: [
            anchorToTurn(
              createFrameworkUserMessage("execution.retry", FINAL_OUTPUT_MISSING),
              turnId,
            ),
          ],
        }),
      );
    }
    return { outcome: { kind: "continue" }, session: store.session() };
  }
  if (decision.kind === "hold_tasks") {
    return {
      outcome: { kind: "waiting", hold: { kind: "tasks", taskIds: [...decision.taskIds] } },
      session: store.session(),
    };
  }
  return settleTurn(runtime, store, { result, stepOutput: endsTurn ? null : stepOutput });
}

const LENGTH_CONTINUATION_PROMPT =
  "Your previous response reached the output length limit before finishing. Continue directly from where it stopped and take the next tool call or complete your reply. Do not repeat completed work and do not mention this notice.";

function countTrailingLengthContinuations(history: readonly ModelMessage[]): number {
  let count = 0;
  for (let i = history.length - 1; i >= 0; i--) {
    const message = history[i];
    if (message?.role === "assistant") continue;
    if (message?.role === "user" && message.content === LENGTH_CONTINUATION_PROMPT) {
      count++;
      continue;
    }
    break;
  }
  return count;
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
  runtime: StepRuntime,
  responseMessages: readonly ModelMessage[],
  result: HarnessStepResult,
  workingTasks: readonly string[],
): ModelMessage[] {
  const call = (result.toolCalls ?? []).find((toolCall) => toolCall.toolName === REPLY_TOOL_NAME);
  if (call === undefined) return [...responseMessages];
  const rejection: ToolResultPart = {
    output: {
      type: "error-text",
      value: runtime.hostPorts.backgroundTasks.renderFinalOutputWhileWorkingError(workingTasks),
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
