import { committedMessages, saveTransition, transition } from "#harness/session-machine/commit.js";
import { changeHistory } from "#harness/session-machine/history.js";
import { fail } from "#harness/session-machine/transitions.js";
import { readTurnState } from "#harness/session-machine/state.js";
import { park } from "#harness/step/park.js";
import type { ModelMessage } from "ai";

import type { ApprovalMemory } from "#approval/evaluation.js";
import type { Step } from "#harness/step/context.js";
import type { SuspendedStep } from "#harness/session-machine/view.js";
import type {
  HarnessSessionBase,
  HarnessToolLookup,
  StepInput,
  StepResult,
} from "#harness/types.js";
import {
  approvalMemory,
  askApprovals,
  openLimit,
  requestLimit,
  responsePolicyRequestIds,
} from "./approvals.js";
import { checkSessionUsageLimit, DEFAULT_SESSION_USAGE_LIMIT } from "./budget.js";
import { isEmptyInput } from "./delivery.js";
import { commitSignIn, type SignInStop } from "./sign-in-callbacks.js";
import { requesterOf } from "./sign-ins.js";

export {
  admitHumanInput,
  applyHumanDecisions,
  settleHumanInput,
  type HumanDecisions,
  type HumanInputIntake,
} from "./intake.js";
export { openDeferredApprovals, queueInput } from "./approvals.js";
export { compactInput, turnInputOnly, withoutTurnInput } from "./delivery.js";
export type { PendingResponder } from "./responders.js";
export { readHitlState } from "./requests.js";
export {
  callsBackFor,
  localSignInCallback,
  ownCallbacks,
  ResumeSignInKey,
  settleSignIns,
  signInsAnswered,
  signInsEnded,
  type AnsweredSignIn,
  type OwnCallbacks,
  type ResumeSignIn,
  type SignInAnswer,
  type SignInCallback,
  type SignInEnding,
} from "./sign-in-callbacks.js";
export { holdsHitlRequests } from "./view.js";

export async function askStepApprovals(
  step: Step,
  input: Omit<SuspendedStep, "approved"> & { readonly tools: HarnessToolLookup },
): Promise<void> {
  const change = askApprovals(step.view(), {
    ...input,
    requester: currentRequester(step),
    responseAuthRequiredRequestIds: responsePolicyRequestIds(input.tools, input.requests),
  });
  await step.apply(change, [...step.session.history, ...committedMessages(change)]);
}

export async function stopForSignIn(step: Step, signIn: SignInStop): Promise<StepResult> {
  return commitSignIn(
    step,
    { calls: signIn.calls, challenges: signIn.challenges, requester: currentRequester(step) },
    step.session.history,
  );
}

export async function enforceBudget(
  step: Step,
  messages: readonly ModelMessage[],
): Promise<StepResult | undefined> {
  const limit = checkSessionUsageLimit({
    canAsk: step.emit !== undefined && step.config.capabilities?.requestInput === true,
    limit: step.config.sessionUsageLimit ?? DEFAULT_SESSION_USAGE_LIMIT,
    session: step.session,
    turnSequence: step.position().sequence,
    usage: step.view().projection.view.usage.total,
    window: step.view().projection.usageWindow,
  });
  if (limit.kind === "within") return undefined;
  if (limit.kind === "ask") {
    step.session = changeHistory(step.session, { extend: messages });
    if (openLimit(step.view())?.interactionId !== limit.ask.interactionId)
      await step.apply(requestLimit(step.view(), limit.ask), step.session.history);
    return park(step);
  }
  await step.apply(
    fail(step.view(), {
      code: limit.code,
      details: limit.details,
      message: limit.message,
      terminal: true,
    }),
  );
  return { next: { done: true, output: "" }, session: step.session };
}

export function humanInputContext(step: Step): { readonly approvalMemory: ApprovalMemory } {
  return { approvalMemory: approvalMemory(step.view()) };
}

export function takeDeferredMessage<T extends HarnessSessionBase>(
  session: T,
): { readonly message?: StepInput["message"]; readonly session: T } {
  const { queued, ...turn } = readTurnState(session.state);
  if (queued?.message === undefined) return { session };
  const { message, ...rest } = queued;
  return {
    message,
    session: saveTransition(
      session,
      transition({
        events: [],
        turn: isEmptyInput(rest) ? turn : { ...turn, queued: rest },
      }),
    ),
  };
}

function currentRequester(step: Step): SuspendedStep["requester"] {
  const auth = requesterOf(step.ctx);
  return auth?.principalType === "anonymous" ? null : auth;
}
