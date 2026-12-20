import { coreHost } from "#context/core-host.js";
import { decideAfterModel } from "#kernel/after-model.js";
import { changeHistory } from "#harness/session-machine/history.js";
import type { ModelMessage, ToolSet, TypedToolCall } from "ai";

import type { StepResult } from "#harness/types.js";
import { resolveAssistantStepText } from "#harness/messages.js";
import type { HarnessStepResult } from "#execution/model-port/step-hooks.js";
import { appendMissingToolResultMessages } from "#execution/model-port/call/response.js";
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
import type { ToolResultPart } from "#harness/session-machine/suspended-steps.js";
import { clearTurnClientContextState } from "#harness/turn-client-context.js";
import {
  createToolResultMessagePartFromToolError,
  isToolResultError,
} from "#harness/action-result-helpers.js";
import { parkBatch } from "#execution/hitl/intake.js";
import { getInvalidToolCallInputError } from "#execution/tool-port/tool-call-input-errors.js";
import { runNextStage } from "#execution/core/harness-next.js";
import { OUTPUT_SCHEMA_NOT_FULFILLED } from "#execution/core/structured-output-harness.js";
import { withPromptMeasurement } from "#execution/compaction/engine.js";
import { createLogger } from "#context/logging.js";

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
    providerExecutedOutcomeIds.size > 0
      ? coreHost().provider?.normalizeProviderToolHistory
      : undefined;
  const normalizedProviderHistory =
    normalizeHistory !== undefined
      ? normalizeHistory({
          messages: rawResponseMessages,
          profile: input.profile,
          providerExecutedOutcomeIds,
        })
      : { messages: rawResponseMessages, outcomeEndsResponse: false };
  const responseMessages = await runtime.hostPorts.host.attachments.stageToolResultMedia(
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

  const {
    approvalRequests = [],
    continuations = [],
    excludedTools,
    policyApprovals,
    promotedTasks = [],
    signIns = [],
    workflow = [],
  } = result;

  if (
    workflow.length ||
    promotedTasks.length ||
    continuations.length ||
    approvalRequests.length ||
    signIns.length
  ) {
    const endsTurn =
      workflow.length === 0 &&
      !normalizedProviderHistory.outcomeEndsResponse &&
      (await stepEndsTurn(result, responseMessages, input.endsTurnTools));
    return await parkBatch(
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
        continuations,
        promoted: promotedTasks,
        signIns,
        workflowCalls: workflow.map(({ callId, input: callInput, toolName }) => ({
          input: callInput,
          toolCallId: callId,
          toolName,
        })),
      },
    );
  }

  const workingTasks =
    runtime.hostPorts.host.backgroundTasks?.workingTaskIds(store.session()) ?? [];
  const endsTurn = await stepEndsTurn(result, responseMessages, input.endsTurnTools);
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

  return await runNextStage(runtime, store, {
    defaultAction: () => {
      if (decision.kind === "continue") return { model: true };
      if (decision.kind === "hold_tasks") return { wait: "tasks" };
      return { settle: { ...(stepOutput !== null && !endsTurn && { text: stepOutput }) } };
    },
    lastStep: () => ({
      endedTurn: endsTurn,
      finishReason: result.finishReason,
      text: result.text ?? "",
      toolCalls: ((result.toolCalls ?? []) as TypedToolCall<ToolSet>[]).map((call) => ({
        callId: call.toolCallId,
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
