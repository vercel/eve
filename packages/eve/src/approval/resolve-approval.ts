import { strictestApproval } from "#approval/agent.js";
import type { ApprovalPolicy } from "#approval/definition.js";
import { ROOT_RUNTIME_AGENT_NODE_ID } from "#context/key-names.js";
import type { CompiledBundle } from "#execution/session/runtime-context-keys.js";

export function resolveAgentApproval(
  bundle: Pick<CompiledBundle, "graph" | "nodeId" | "resolvedAgent">,
): ApprovalPolicy | undefined {
  const root = bundle.graph.nodesByNodeId.get(ROOT_RUNTIME_AGENT_NODE_ID)?.agent.config?.approval;
  if (bundle.nodeId === undefined || bundle.nodeId === ROOT_RUNTIME_AGENT_NODE_ID) return root;
  const own = bundle.resolvedAgent.config?.approval;
  if (own === undefined) return root;
  return root === undefined ? own : strictestApproval([root, own]);
}
