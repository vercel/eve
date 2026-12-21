import type { ApprovalResponseContext, ApprovalResponseDecision } from "#approval/definition.js";

export interface RequesterIdentity {
  readonly authenticator: string;
  readonly issuer?: string;
  readonly principalId: string;
  readonly principalType: string;
}

export const REQUESTER_ONLY_FEEDBACK =
  "Only the person who requested this action can respond to this approval.";

export const REQUESTER_ONLY_QUESTION_FEEDBACK =
  "Only the person who started this request can answer this question.";

export const UNAUTHENTICATED_QUESTION_FEEDBACK =
  "Authentication is required to answer this question.";

export function requesterIdentity(
  auth: RequesterIdentity | null | undefined,
): RequesterIdentity | null {
  if (auth == null || auth.principalType === "anonymous") return null;
  return auth.issuer === undefined
    ? {
        authenticator: auth.authenticator,
        principalId: auth.principalId,
        principalType: auth.principalType,
      }
    : {
        authenticator: auth.authenticator,
        issuer: auth.issuer,
        principalId: auth.principalId,
        principalType: auth.principalType,
      };
}

export function sameResponder(left: RequesterIdentity, right: RequesterIdentity): boolean {
  return (
    left.authenticator === right.authenticator &&
    (left.issuer ?? "") === (right.issuer ?? "") &&
    left.principalType === right.principalType &&
    left.principalId === right.principalId
  );
}

export function checkQuestionResponder(
  requester: RequesterIdentity | null | undefined,
  responder: RequesterIdentity | null | undefined,
): { readonly status: "allowed" } | { readonly status: "rejected"; readonly reason: string } {
  const owner = requesterIdentity(requester);
  if (owner === null) return { status: "allowed" };
  const candidate = requesterIdentity(responder);
  if (candidate === null) {
    return { reason: UNAUTHENTICATED_QUESTION_FEEDBACK, status: "rejected" };
  }
  return sameResponder(owner, candidate)
    ? { status: "allowed" }
    : { reason: REQUESTER_ONLY_QUESTION_FEEDBACK, status: "rejected" };
}

export function requesterOnlyResponse<TInput = unknown>(
  context: Pick<ApprovalResponseContext<TInput>, "request" | "response">,
): ApprovalResponseDecision {
  const requester = context.request.principal;
  return requester === null || sameResponder(requester, context.response.principal)
    ? { status: "allowed" }
    : { reason: REQUESTER_ONLY_FEEDBACK, status: "rejected" };
}
