import {
  type Approval,
  type ApprovalPolicy,
  type ApprovalResponsePolicy,
  type ApprovalStatus,
  resolveApprovalPolicy,
} from "#approval/definition.js";
import { requesterOnlyResponse } from "#approval/requester-only.js";
import { normalizeApprovalStatus } from "#approval/status.js";
import {
  isSteeredApprovalPolicy,
  isSteeredResponseContext,
  markSteeredApprovalPolicy,
} from "#approval/steered-marker.js";

function rank(status: ApprovalStatus): number {
  const normalized = normalizeApprovalStatus(status);
  const type = typeof normalized === "object" ? normalized.type : normalized;
  return type === "denied" ? 3 : type === "user-approval" ? 2 : type === "approved" ? 1 : 0;
}

const composedPolicies = /*#__PURE__*/ new WeakMap<ApprovalPolicy, readonly ApprovalPolicy[]>();

function flattenApprovalPolicies(policies: readonly ApprovalPolicy[]): readonly ApprovalPolicy[] {
  const unique: ApprovalPolicy[] = [];
  const seen = new Set<ApprovalPolicy>();
  for (const policy of policies) {
    for (const leaf of composedPolicies.get(policy) ?? [policy]) {
      if (!seen.has(leaf)) {
        seen.add(leaf);
        unique.push(leaf);
      }
    }
  }
  return unique;
}

export function combineApproval(
  inherited: ApprovalPolicy | undefined,
  own: ApprovalPolicy | undefined,
): ApprovalPolicy | undefined {
  if (inherited === undefined) return own;
  if (own === undefined || own === inherited) return inherited;
  return strictestApproval([inherited, own]);
}

export function strictestApproval(policies: readonly ApprovalPolicy[]): ApprovalPolicy {
  const flat = flattenApprovalPolicies(policies);
  if (flat.length === 1) return flat[0]!;
  const combined: ApprovalPolicy = async (ctx) => {
    let strictest: ApprovalStatus = undefined;
    for (const policy of flat) {
      const status = await policy(ctx);
      if (rank(status) >= rank(strictest)) strictest = status;
      if (rank(strictest) === 3) break;
    }
    return strictest;
  };
  const result = flat.some(isSteeredApprovalPolicy)
    ? markSteeredApprovalPolicy(combined)
    : combined;
  composedPolicies.set(result, flat);
  return result;
}

function withSteeredResponseGuard<TInput>(
  response: ApprovalResponsePolicy<TInput>,
): ApprovalResponsePolicy<TInput> {
  return (ctx) => {
    if (isSteeredResponseContext(ctx)) {
      const callerOnly = requesterOnlyResponse(ctx);
      if (callerOnly.status === "rejected") return callerOnly;
    }
    return response(ctx);
  };
}

export function withAgentApproval(
  agent: ApprovalPolicy | undefined,
  own: Approval | undefined,
): Approval | undefined {
  if (agent === undefined) return own;
  if (own === undefined) return agent;
  const ownRequest = resolveApprovalPolicy(own);
  const request = strictestApproval([agent, ownRequest]);
  if (typeof own === "function") return request;
  const steeredGuard = isSteeredApprovalPolicy(agent) || isSteeredApprovalPolicy(ownRequest);
  if (own.response === undefined || !steeredGuard) return { ...own, request };
  return { ...own, request, response: withSteeredResponseGuard(own.response) };
}

export function withAgentApprovalOnEntries<
  T extends {
    readonly agentApprovalIncluded?: boolean;
    readonly approval?: Approval;
    readonly behavior?: { readonly handling?: { readonly kind: string } };
    readonly frameworkAction?: unknown;
    readonly interactionOnly?: boolean;
  },
>(entries: ReadonlyMap<string, T>, agent: ApprovalPolicy | undefined): Map<string, T> {
  if (agent === undefined) return new Map(entries);
  return new Map(
    [...entries].map(([name, entry]) => [
      name,
      entry.agentApprovalIncluded === true ||
      entry.behavior?.handling?.kind === "provider-tool" ||
      entry.frameworkAction !== undefined ||
      entry.interactionOnly === true
        ? entry
        : { ...entry, approval: withAgentApproval(agent, entry.approval) },
    ]),
  );
}
