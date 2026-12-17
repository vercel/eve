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
import { ROOT_RUNTIME_AGENT_NODE_ID } from "#context/key-names.js";
import type { CompiledBundle } from "#runtime/sessions/runtime-context-keys.js";

function rank(status: ApprovalStatus): number {
  const normalized = normalizeApprovalStatus(status);
  const type = typeof normalized === "object" ? normalized.type : normalized;
  if (type === "denied") return 3;
  if (type === "user-approval") return 2;
  if (type === "approved") return 1;
  return 0;
}

export function strictestApproval(policies: readonly ApprovalPolicy[]): ApprovalPolicy {
  const combined: ApprovalPolicy = async (ctx) => {
    let strictest: ApprovalStatus = undefined;
    for (const policy of policies) {
      const status = await policy(ctx);
      if (rank(status) >= rank(strictest)) strictest = status;
      if (rank(strictest) === 3) break;
    }
    return strictest;
  };
  return policies.some(isSteeredApprovalPolicy) ? markSteeredApprovalPolicy(combined) : combined;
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

export function resolveAgentApproval(
  bundle: Pick<CompiledBundle, "graph" | "nodeId" | "resolvedAgent">,
): ApprovalPolicy | undefined {
  const root = bundle.graph.nodesByNodeId.get(ROOT_RUNTIME_AGENT_NODE_ID)?.agent.config?.approval;
  if (bundle.nodeId === undefined || bundle.nodeId === ROOT_RUNTIME_AGENT_NODE_ID) return root;
  const own = bundle.resolvedAgent.config?.approval;
  if (own === undefined) return root;
  return root === undefined ? own : strictestApproval([root, own]);
}
