import { combineApproval } from "#approval/agent.js";
import type { Approval } from "#approval/definition.js";

export function resolveAgentApproval(
  rootApproval: Approval | undefined,
  ownApproval?: Approval,
): Approval | undefined {
  return combineApproval(rootApproval, ownApproval);
}
