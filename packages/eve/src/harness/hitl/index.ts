import { saveTransition, transition } from "#harness/session-machine/commit.js";
import { readTurnState } from "#harness/session-machine/state.js";
import type { HarnessSessionBase, StepInput } from "#harness/types.js";
import { isEmptyInput } from "./delivery.js";

export {
  admitAnswers,
  approvalMemory,
  askApprovals,
  askRecheckedApprovals,
  clearQueuedInput,
  dispatch,
  openDeferredApprovals,
  openLimit,
  queueInput,
  requestLimit,
  requireSignIn,
  responsePolicyRequestIds,
  settleApprovals,
  settleLimit,
  withdrawSignIns,
  withdrawUnavailable,
  type RunnableCall,
} from "./approvals.js";
export { checkSessionUsageLimit, DEFAULT_SESSION_USAGE_LIMIT } from "./budget.js";
export {
  compactInput,
  deliver,
  isEmptyInput,
  resolveTextInput,
  resolveTypedApproval,
  turnInputOnly,
  typedResponseId,
  withoutResponses,
  withoutSettledInput,
  withoutTurnInput,
  type ResolvedStepInput,
} from "./delivery.js";
export { readHitlState } from "./requests.js";
export { checkResponders, weighResponders, type PendingResponder } from "./responders.js";
export { holdsHitlRequests } from "./view.js";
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
} from "#execution/hitl/sign-in-callbacks.js";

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
