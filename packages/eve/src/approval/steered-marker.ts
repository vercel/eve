import type { ApprovalPolicy } from "#approval/definition.js";
import { contextScopeValue, withContextScopeValue } from "#context/container.js";

const STEERED_APPROVAL_POLICY = Symbol.for("eve.approval.steered");
const STEERED_ASKED = Symbol.for("eve.approval.steeredAsked");

interface SteeredAskTracker {
  asked: boolean;
}

export function recordSteeredAsk(): void {
  const tracker = contextScopeValue<SteeredAskTracker>(STEERED_ASKED);
  if (tracker !== undefined) tracker.asked = true;
}

export async function trackSteeredAsk<T>(
  run: () => T | Promise<T>,
): Promise<{ readonly value: T; readonly asked: boolean }> {
  const tracker: SteeredAskTracker = { asked: false };
  const value = await withContextScopeValue(STEERED_ASKED, tracker, run);
  return { value, asked: tracker.asked };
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
