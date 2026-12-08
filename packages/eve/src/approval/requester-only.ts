import type { ApprovalResponseContext, ApprovalResponseDecision } from "#approval/definition.js";
import type { SessionAuthContext } from "#channel/types.js";

export const REQUESTER_ONLY_FEEDBACK =
  "Only the person who requested this action can respond to this approval.";

export type Responder = Pick<
  SessionAuthContext,
  "authenticator" | "issuer" | "principalId" | "principalType"
>;

export function requesterOf(caller: SessionAuthContext | null): {
  readonly requester?: Responder;
} {
  if (caller === null || caller.principalType === "anonymous") return {};
  const { authenticator, issuer, principalId, principalType } = caller;
  return {
    requester: {
      authenticator,
      principalId,
      principalType,
      ...(issuer !== undefined && { issuer }),
    },
  };
}

export function sameResponder(left: Responder, right: Responder): boolean {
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
