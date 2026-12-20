import { strictestApproval } from "#approval/agent.js";
import { resolveApprovalPolicy, type Approval, type ApprovalPolicy } from "#approval/definition.js";

export function resolveAgentApproval(
  rootApproval: Approval | undefined,
  ownApproval?: Approval,
): ApprovalPolicy | undefined {
  const root = rootApproval === undefined ? undefined : resolveApprovalPolicy(rootApproval);
  const own = ownApproval === undefined ? undefined : resolveApprovalPolicy(ownApproval);
  if (own === undefined) return root;
  return root === undefined ? own : strictestApproval([root, own]);
}
