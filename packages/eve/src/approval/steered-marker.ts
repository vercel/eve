import type { ApprovalPolicy } from "#approval/definition.js";
import { eveGlobal } from "#shared/eve-global.js";

const STEERED_APPROVAL_POLICY = Symbol.for("eve.approval.steered");

const STEERED_RESPONSE_CONTEXTS = eveGlobal(
  "eve.approval.steeredContexts",
  () => new WeakSet<object>(),
);

export function markSteeredResponseContext(context: object): void {
  STEERED_RESPONSE_CONTEXTS.add(context);
}

export function isSteeredResponseContext(context: object): boolean {
  return STEERED_RESPONSE_CONTEXTS.has(context);
}

export function markSteeredApprovalPolicy<T extends ApprovalPolicy<any>>(policy: T): T {
  Object.defineProperty(policy, STEERED_APPROVAL_POLICY, { value: true });
  return policy;
}

export function isSteeredApprovalPolicy(policy: unknown): boolean {
  return (
    typeof policy === "function" &&
    (policy as { readonly [STEERED_APPROVAL_POLICY]?: true })[STEERED_APPROVAL_POLICY] === true
  );
}
