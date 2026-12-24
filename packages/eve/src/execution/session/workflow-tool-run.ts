import { deliverWorkflowRelay } from "#hosts/workflow/tools/owner.js";
import type { AppliedRunMessage } from "#hosts/workflow/tools/apply-run-messages.js";
import {
  isAgentSessionMessage,
  runMessageBatchBudget,
  type WorkflowToolAskRequest,
  type WorkflowToolRunMessage,
  type WorkflowToolRunRequestMessage,
  type WorkflowToolRunWithdrawMessage,
} from "#execution/tools/workflow/messages.js";
import {
  withdrawFinishedRunQuestionsStep,
  withdrawWorkflowToolRunQuestionStep,
} from "#hosts/workflow/tools/withdraw-step.js";
import type { SessionStateCursor } from "#execution/session/state-cursor.js";
import { isWorkflowMessage, type SessionInboxReader } from "#execution/session-inbox/inbox.js";
import {
  isActiveWorkflowTaskRun,
  isContinuationWakeMessage,
  type WorkflowToolWakeMessage,
} from "#execution/tools/workflow/continuation-state.js";
import { workflowAskPayload } from "#hosts/workflow/tools/owner-inbox.js";
import { runProxySubagentEventStep } from "#hosts/workflow/subagents/event-proxy-step.js";
import type { SubagentInteractionHookPayload } from "#channel/types.js";
import type { WorkflowAskRoute } from "#harness/hitl/relays.js";

interface HandlerInput<T> {
  readonly cursor: SessionStateCursor;
  readonly message: T;
}

export function isAppliedRunMessage(message: WorkflowToolRunMessage): message is AppliedRunMessage {
  return isAgentSessionMessage(message) || message.kind === "report";
}

export function takeLeadingAppliedRunMessages(
  inbox: SessionInboxReader,
  admits = runMessageBatchBudget(),
): AppliedRunMessage[] {
  return inbox.takeLeading(
    (payload): payload is AppliedRunMessage =>
      isWorkflowMessage(payload) && isAppliedRunMessage(payload) && admits(payload),
  );
}

export function takeLeadingContinuationWakeMessages(
  inbox: SessionInboxReader,
  admits = runMessageBatchBudget(),
): WorkflowToolWakeMessage[] {
  return inbox.takeLeading(
    (payload): payload is WorkflowToolWakeMessage =>
      isWorkflowMessage(payload) && isContinuationWakeMessage(payload) && admits(payload),
  );
}

export async function withdrawOutcomeRunQuestions(
  cursor: SessionStateCursor,
  messages: readonly WorkflowToolWakeMessage[],
): Promise<void> {
  if (!cursor.sessionState.hasProxyInputRequests) return;
  const runIds = new Set(
    messages.flatMap((message) => (message.kind === "outcome" ? [message.from.runId] : [])),
  );
  for (const runId of runIds) {
    await cursor.advance((current) => withdrawFinishedRunQuestionsStep({ ...current, runId }));
  }
}

export async function proxySubagentInteraction(input: {
  readonly cursor: SessionStateCursor;
  readonly payload: SubagentInteractionHookPayload;
}): Promise<void> {
  await input.cursor.advance((state) =>
    runProxySubagentEventStep({ directChild: true, hookPayload: input.payload, ...state }),
  );
}

export async function handleWorkflowToolRunMessage(
  input: HandlerInput<Exclude<WorkflowToolRunMessage, AppliedRunMessage | WorkflowToolWakeMessage>>,
): Promise<void> {
  const { message } = input;
  switch (message.kind) {
    case "request":
      await handleWorkflowToolRunRequest({ ...input, message });
      return;
    case "withdraw":
      await handleWorkflowToolRunWithdraw({ ...input, message });
      return;
  }
}

async function handleWorkflowToolRunRequest(
  input: HandlerInput<WorkflowToolRunRequestMessage>,
): Promise<void> {
  const { cursor, message } = input;
  const { runId, taskId } = message.from;
  const state = cursor.sessionState.snapshot.session.state;
  if (taskId !== undefined && !isActiveWorkflowTaskRun(state, taskId, runId)) return;
  const { request } = message;
  if (request.kind === "relay") {
    await deliverWorkflowRelay({ ...message, request }, async () => {
      await cursor.advance((state) =>
        runProxySubagentEventStep({ hookPayload: request.event, runId, ...state }),
      );
    });
    return;
  }
  await cursor.advance((state) =>
    runProxySubagentEventStep({
      hookPayload: workflowAskPayload({ ...message, request }),
      runId,
      workflowAsk: createWorkflowAskRoute(request),
      ...state,
    }),
  );
}

async function handleWorkflowToolRunWithdraw(
  input: HandlerInput<WorkflowToolRunWithdrawMessage>,
): Promise<void> {
  const { cursor, message } = input;
  await cursor.advance((state) =>
    withdrawWorkflowToolRunQuestionStep({
      ...state,
      control: message.control,
      requestId: message.replyTo,
      runId: message.from.runId,
    }),
  );
}

function createWorkflowAskRoute(ask: WorkflowToolAskRequest): WorkflowAskRoute {
  return { control: ask.control };
}
