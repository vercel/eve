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
import { REPLY_TOOL_NAME } from "#protocol/reply-tool.js";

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

function composeResponsePolicies(
  outer: ApprovalResponsePolicy | undefined,
  inner: ApprovalResponsePolicy | undefined,
): ApprovalResponsePolicy | undefined {
  if (outer === undefined) return inner;
  if (inner === undefined || inner === outer) return outer;
  return async (ctx) => {
    const outerResult = await outer(ctx);
    if (outerResult.status === "rejected") return outerResult;
    return await inner(ctx);
  };
}

export function combineApproval(
  inherited: Approval | undefined,
  own: Approval | undefined,
): Approval | undefined {
  if (inherited === undefined) return own;
  if (own === undefined || own === inherited) return inherited;
  const request = strictestApproval([resolveApprovalPolicy(inherited), resolveApprovalPolicy(own)]);
  const prompt =
    (typeof own === "object" ? own.prompt : undefined) ??
    (typeof inherited === "object" ? inherited.prompt : undefined);
  const response = composeResponsePolicies(
    typeof inherited === "object" ? inherited.response : undefined,
    typeof own === "object" ? own.response : undefined,
  );
  if (prompt === undefined && response === undefined) return request;
  return {
    ...(prompt !== undefined && { prompt }),
    request,
    ...(response !== undefined && { response }),
  };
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
  agent: Approval | undefined,
  own: Approval | undefined,
): Approval | undefined {
  if (agent === undefined) return own;
  if (own === undefined) return agent;
  const agentRequest = resolveApprovalPolicy(agent);
  const ownRequest = resolveApprovalPolicy(own);
  const request = strictestApproval([agentRequest, ownRequest]);
  const prompt =
    (typeof own === "object" ? own.prompt : undefined) ??
    (typeof agent === "object" ? agent.prompt : undefined);
  const rawResponse = composeResponsePolicies(
    typeof agent === "object" ? agent.response : undefined,
    typeof own === "object" ? own.response : undefined,
  );
  const steeredGuard = isSteeredApprovalPolicy(agentRequest) || isSteeredApprovalPolicy(ownRequest);
  const response =
    rawResponse !== undefined && steeredGuard ? withSteeredResponseGuard(rawResponse) : rawResponse;
  if (prompt === undefined && response === undefined) return request;
  return {
    ...(prompt !== undefined && { prompt }),
    request,
    ...(response !== undefined && { response }),
  };
}

export type AgentApprovalScope = "inherit" | "deny-only" | "none";

export function denyOnlyApproval(policy: Approval): ApprovalPolicy {
  return async (ctx) => {
    const status = normalizeApprovalStatus(await resolveApprovalPolicy(policy)(ctx));
    const type = typeof status === "object" ? status.type : status;
    return type === "denied" ? status : "approved";
  };
}

export function approvalScopeOf(definition: {
  readonly name: string;
  readonly behavior?: { readonly handling?: { readonly kind: string } };
  readonly frameworkAction?: unknown;
  readonly frameworkTool?: boolean;
  readonly interactionOnly?: boolean;
  readonly workflowProgram?: { readonly tools?: boolean };
}): AgentApprovalScope {
  if (definition.interactionOnly === true) return "none";
  if (definition.frameworkAction !== undefined) return "none";
  if (definition.behavior?.handling?.kind === "provider-tool") return "none";
  if (definition.name === REPLY_TOOL_NAME && definition.frameworkTool === true) return "none";
  if (definition.workflowProgram?.tools === true) return "deny-only";
  return "inherit";
}

export function composeCatalogEntry<
  T extends {
    readonly name: string;
    readonly approval?: Approval;
    readonly behavior?: { readonly handling?: { readonly kind: string } };
    readonly composeAgentApproval?: (agentApproval: Approval) => {
      readonly approval?: Approval;
      readonly execute?: (input: any, options: any) => any;
    };
    readonly frameworkAction?: unknown;
    readonly frameworkTool?: boolean;
    readonly interactionOnly?: boolean;
    readonly workflowProgram?: { readonly tools?: boolean };
  },
>(definition: T, agentApproval: Approval | undefined): T {
  if (agentApproval === undefined) return definition;
  if (definition.composeAgentApproval !== undefined) {
    const patch = definition.composeAgentApproval(agentApproval);
    return { ...definition, ...patch, composeAgentApproval: undefined };
  }
  const scope = approvalScopeOf(definition);
  if (scope === "none") return definition;
  const policy = scope === "deny-only" ? denyOnlyApproval(agentApproval) : agentApproval;
  const approval = withAgentApproval(policy, definition.approval);
  return approval === definition.approval ? definition : { ...definition, approval };
}
