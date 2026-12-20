import { readActiveContextKey, type AlsContext } from "#context/container.js";
import { ContextKey, type ContextReader } from "#context/key.js";
import type { ApprovalPolicy } from "#approval/definition.js";
import type { ResolvedChannelDefinition, ResolvedConnectionDefinition } from "#runtime/types.js";
import type { ConnectionRegistry } from "#shared/connection-registry.js";

export interface SubscriptionAccessSnapshot {
  readonly agentApproval?: ApprovalPolicy;
  readonly channels: readonly ResolvedChannelDefinition[];
  readonly connections: readonly ResolvedConnectionDefinition[];
  readonly registry?: ConnectionRegistry;
  readonly subagent: boolean;
}

const EMPTY_ACCESS: SubscriptionAccessSnapshot = Object.freeze({
  channels: [],
  connections: [],
  subagent: false,
});

export const SubscriptionAccessKey = /*#__PURE__*/ new ContextKey<SubscriptionAccessSnapshot>(
  "eve.internal.subscriptionAccess",
);

export function writeSubscriptionAccess(
  ctx: Pick<ContextReader, "get"> | AlsContext,
  snapshot: SubscriptionAccessSnapshot,
): void {
  if ("setVirtualContext" in ctx && typeof ctx.setVirtualContext === "function") {
    ctx.setVirtualContext(SubscriptionAccessKey, snapshot);
  }
}

export function readSubscriptionAccess(
  ctx?: Pick<ContextReader, "get">,
): SubscriptionAccessSnapshot {
  const snapshot =
    ctx !== undefined
      ? ctx.get(SubscriptionAccessKey)
      : readActiveContextKey(SubscriptionAccessKey);
  return snapshot ?? EMPTY_ACCESS;
}
