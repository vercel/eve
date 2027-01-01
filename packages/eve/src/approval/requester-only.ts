import type { ApprovalResponseContext, ApprovalResponseDecision } from "#approval/definition.js";
import { ANONYMOUS_PRINCIPAL, principalOf, type PrincipalAuth } from "#kernel/principal.js";
import type { SessionAuthContext } from "#shared/session-types.js";

export const REQUESTER_ONLY_FEEDBACK =
  "Only the person who requested this action can respond to this approval.";

export const UNAUTHENTICATED_QUESTION_FEEDBACK =
  "Authentication is required to answer this question.";

export function isUnauthenticatedQuestionResponder(
  requester: PrincipalAuth | null | undefined,
  responder: PrincipalAuth | null | undefined,
): boolean {
  return (
    principalOf(requester) !== ANONYMOUS_PRINCIPAL && principalOf(responder) === ANONYMOUS_PRINCIPAL
  );
}

export function sameResponder(left: SessionAuthContext, right: SessionAuthContext): boolean {
  return (
    left.authenticator === right.authenticator &&
    (left.issuer ?? "") === (right.issuer ?? "") &&
    left.principalType === right.principalType &&
    left.principalId === right.principalId
  );
}

export function requesterOnlyResponse<TInput = unknown>(
  context: Pick<ApprovalResponseContext<TInput>, "request" | "response">,
): ApprovalResponseDecision {
  const requester = context.request.principal;
  return requester === null || sameResponder(requester, context.response.principal)
    ? { status: "allowed" }
    : { reason: REQUESTER_ONLY_FEEDBACK, status: "rejected" };
}
