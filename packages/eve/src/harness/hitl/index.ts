import { saveTransition, transition } from "#harness/session-machine/commit.js";
import { readTurnState } from "#harness/session-machine/state.js";
import type { HarnessSessionBase, StepInput } from "#harness/types.js";
import { isEmptyInput } from "./input-queue.js";

export {
  admitAnswers,
  approvalMemory,
  askApprovals,
  askRecheckedApprovals,
  dispatch,
  expireApprovals,
  openDeferredApprovals,
  responsePolicyRequestIds,
  settleApprovals,
  withdrawUnavailable,
  type RunnableCall,
} from "./approvals.js";
export {
  earliestInteractionDeadline,
  INTERACTION_EXPIRED_REASON,
  interactionDeadline,
  isInteractionExpired,
  parseInteractionExpiresAt,
} from "./deadlines.js";
export { clearQueuedInput, queueInput } from "./input-queue.js";
export { openLimit, requestLimit, settleLimit } from "./limits.js";
export { expireSignIns, requireSignIn, withdrawSignIns } from "./sign-in-requests.js";
export {
  checkSessionUsageLimit,
  DEFAULT_SESSION_USAGE_LIMIT,
  normalizeSessionUsageLimit,
  type NormalizedSessionUsageLimit,
  type SessionUsageLimitCheck,
} from "./budget.js";
export {
  resolveHumanIntake,
  type HumanIntakeInput,
  type HumanIntakeResult,
} from "./default-intake.js";
export {
  compactInput,
  isEmptyInput,
  resolveTextInput,
  resolveTypedApproval,
  turnInputOnly,
  typedResponseId,
  withoutHistory,
  withoutResponses,
  withoutTurnInput,
  type ResolvedStepInput,
} from "./delivery.js";
export { readHitlState } from "./requests.js";
export {
  checkResponders,
  weighResponders,
  type PendingResponder,
  type ResponderCheck,
} from "./responders.js";
export { standingAnswers } from "./interaction-ledger.js";
export { holdsHitlRequests } from "./view.js";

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
