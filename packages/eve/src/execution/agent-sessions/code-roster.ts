import { runtimeNodeId, type SessionAgent } from "#runtime/sessions/session-agent.js";
import { NonRetryableError } from "#shared/run-errors.js";
import { AGENT_TOOL_DESCRIPTION, AGENT_TOOL_NAME } from "#tools/framework/agent-contract.js";
import type { WorkflowAgentMetadata } from "#tools/workflow-definition.js";
import type { AgentRoster } from "./roster.js";
import { agentActionInput } from "./target.js";

export interface DeclaredCodeSubagent {
  readonly agent: SessionAgent;
  readonly description: string;
  readonly name: string;
}

export interface CodeRosterOwner {
  readonly agent: SessionAgent;
  readonly subagents: ReadonlyMap<string, DeclaredCodeSubagent>;
}

const isCopy = (owner: CodeRosterOwner, name: string) =>
  name === AGENT_TOOL_NAME && !owner.subagents.has(name);

export function codeAgentDelegates(
  owner: CodeRosterOwner,
  isRootSession: boolean,
): Readonly<Record<string, WorkflowAgentMetadata>> {
  return {
    ...(isRootSession &&
      isCopy(owner, AGENT_TOOL_NAME) && {
        [AGENT_TOOL_NAME]: { description: owner.agent.description ?? "" },
      }),
    ...Object.fromEntries(
      [...owner.subagents.values()].map(({ description, name }) => [name, { description }]),
    ),
  };
}

export function codeAgentRoster(owner: CodeRosterOwner): AgentRoster {
  return {
    childRuntime: (target) => ({
      agent:
        target.source.type === "runtime" ? owner.agent : declared(owner, target.action.name).agent,
    }),
    remoteAgentNames: () => [],
    resolveAction(callId, input) {
      const name = input.target;
      const common = { callId, input: agentActionInput(input), name, subagentName: name };
      if (isCopy(owner, name)) {
        return {
          ...common,
          description: AGENT_TOOL_DESCRIPTION,
          kind: "subagent-call",
          nodeId: runtimeNodeId(owner.agent),
        };
      }
      const { agent, description } = declared(owner, name);
      return { ...common, description, kind: "subagent-call", nodeId: runtimeNodeId(agent) };
    },
    runtimeOverrides: async (name) => {
      throw new NonRetryableError(
        `ctx.agent("${name}", { model }) can't override the model of an agent defined in code yet.`,
      );
    },
    startTarget(action, isRootSession) {
      if (action.kind !== "subagent-call") {
        throw new NonRetryableError(
          `Agent "${owner.agent.id}" has no remote agent "${action.name}".`,
        );
      }
      if (isCopy(owner, action.subagentName)) {
        if (!isRootSession) {
          throw new NonRetryableError(
            'The built-in "agent" tool is only available to the root session.',
          );
        }
        return { action, kind: "local", source: { type: "runtime" } };
      }
      const { description } = declared(owner, action.subagentName);
      return { action, kind: "local", source: { description, type: "local" } };
    },
  };
}

function declared(owner: CodeRosterOwner, name: string): DeclaredCodeSubagent {
  const subagent = owner.subagents.get(name);
  if (subagent === undefined) {
    throw new NonRetryableError(`Agent target "${name}" is not available to this agent.`);
  }
  return subagent;
}
