import type { AgentSessionContext } from "#execution/agent-sessions/context.js";
import { ownerReference } from "#execution/agent-sessions/owner.js";
import type { AgentRoster } from "#execution/agent-sessions/roster-config.js";
import { resolveSessionAgent } from "#execution/session/session-agent-resolution.js";

export {
  agentConfigRoster,
  createDirectChildRuntime,
  type AgentConfigRosterSource,
  type AgentRoster,
  type LocalStartTarget,
} from "#execution/agent-sessions/roster-config.js";

export async function loadAgentRoster(context: AgentSessionContext): Promise<AgentRoster> {
  return (await resolveSessionAgent(ownerReference(context))).roster(context.dynamicSelections);
}
