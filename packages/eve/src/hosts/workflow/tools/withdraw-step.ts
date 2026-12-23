import { readDurableSession } from "#execution/durable-session-store.js";
import type {
  Entered,
  PublishedSessionEvents,
  SessionStepInput,
  SessionStepState,
} from "#execution/publish-session-events.js";
import { commitSessionStep } from "#execution/publish-session-events.js";
import { expireInteractionsDuringCalls } from "#execution/session/expire-interactions.js";
import { type SessionStateTransition } from "#execution/session/state-delta.js";
import { withSessionStateDelta } from "#execution/session/step-state-delta.js";
import type { WorkflowToolRunControlMessage } from "#execution/tools/workflow/messages.js";
import { resumeRoutedHook } from "#execution/hosts.js";
import { readHitlState } from "#harness/hitl/index.js";
import type { Relay } from "#harness/hitl/relays.js";
import { finishRun } from "#harness/session-machine/transitions.js";
import { isRunTargetGone } from "#shared/run-errors.js";

async function ignoreGoneTarget(pending: Promise<unknown>): Promise<void> {
  try {
    await pending;
  } catch (error) {
    if (isRunTargetGone(error)) return;
    const status =
      typeof error === "object" && error !== null ? Reflect.get(error, "status") : undefined;
    if (status === 404 || status === 409 || status === 410) return;
    throw error;
  }
}

export async function withdrawWorkflowToolRunQuestionStep(
  input: WithdrawQuestionInput,
): Promise<SessionStateTransition> {
  "use step";
  return await withSessionStateDelta(input, withdrawWorkflowToolRunQuestion);
}

type WithdrawQuestionInput = SessionStepInput & {
  readonly control: string;
  readonly requestId: string;
  readonly runId: string;
};

async function withdrawWorkflowToolRunQuestion(
  input: Entered<WithdrawQuestionInput>,
): Promise<PublishedSessionEvents> {
  const decision: WorkflowToolRunControlMessage = {
    kind: "withdrawn",
    requestId: input.requestId,
  };
  await ignoreGoneTarget(resumeRoutedHook(input.control, decision));
  return await relayWithdrawnRequests(
    input,
    (requestId, route) =>
      requestId === input.requestId &&
      route.workflowAsk !== undefined &&
      route.runId === input.runId,
  );
}

export async function withdrawFinishedRunQuestionsStep(
  input: SessionStepInput & { readonly runId: string },
): Promise<SessionStateTransition> {
  "use step";
  return await withSessionStateDelta(input, (target) =>
    relayWithdrawnRequests(target, (_requestId, route) => route.runId === target.runId),
  );
}

export async function expireInteractionsDuringCallsStep(
  input: SessionStepInput & { readonly now?: number },
): Promise<SessionStateTransition> {
  "use step";
  return await expireInteractionsDuringCalls(input);
}

export async function relayWithdrawnRequests(
  input: SessionStepState,
  select: (requestId: string, route: Relay) => boolean,
): Promise<PublishedSessionEvents> {
  const { state } = readDurableSession(input.sessionState);
  const requestIds = [...readHitlState(state).relays]
    .filter(([requestId, route]) => select(requestId, route))
    .map(([requestId]) => requestId);
  return await commitSessionStep(input, (view) => [finishRun(view, { requestIds })], {
    origin: "relayed",
  });
}
