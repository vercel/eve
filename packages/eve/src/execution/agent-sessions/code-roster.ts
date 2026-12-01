import { randomUUID } from "node:crypto";

import { subagentNodeId } from "#definitions/delegation.js";
import { codeModelDefinition } from "#definitions/model.js";
import {
  InvalidRuntimeModelSelectionError,
  resolveRuntimeModelSelection,
} from "#runtime/agent/resolve-model.js";
import type { RemoteAgentDefinition } from "#public/definitions/remote-agent.js";
import { runtimeNodeId, type SessionAgent } from "#runtime/sessions/session-agent.js";
import { toErrorMessage } from "#shared/errors.js";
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

export interface DeclaredCodeRemoteSubagent {
  readonly description: string;
  readonly name: string;
  readonly remote: RemoteAgentDefinition;
}

export interface CodeRosterOwner {
  readonly agent: SessionAgent;
  readonly remoteSubagents?: ReadonlyMap<string, DeclaredCodeRemoteSubagent>;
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
    ...Object.fromEntries(
      [...(owner.remoteSubagents?.values() ?? [])].map(({ description, name }) => [
        name,
        { description },
      ]),
    ),
  };
}

export function codeAgentRoster(owner: CodeRosterOwner): AgentRoster {
  const remoteEntries = [...(owner.remoteSubagents?.values() ?? [])].map(({ name, remote }) => {
    const nodeId = subagentNodeId(name);
    return {
      definition: {
        ...remote,
        logicalPath: `subagents/${name}.ts`,
        name,
        nodeId,
        sourceId: "code:agent",
        sourceKind: "module" as const,
        get url(): string {
          const resolved = typeof remote.url === "function" ? remote.url() : remote.url;
          if (typeof resolved !== "string") {
            throw new Error(
              `Remote subagent "${name}" URL resolver returned a non-string value (async URL resolvers are not supported in code-defined agents).`,
            );
          }
          return resolved;
        },
      },
      name,
      nodeId,
    };
  });
  const remoteRegistry: AgentRoster["remote"] =
    remoteEntries.length === 0
      ? undefined
      : {
          dynamicNodeIds: new Set(),
          dynamicResolvers: [],
          preparedTools: [],
          subagentsByName: new Map(
            remoteEntries.map((entry) => [entry.name, { definition: entry.definition }]),
          ),
          subagentsByNodeId: new Map(
            remoteEntries.map((entry) => [entry.nodeId, { definition: entry.definition }]),
          ),
        };
  return {
    childRuntime: (target, runtimeOverrides) => {
      const baseAgent =
        target.source.type === "runtime" ? owner.agent : declared(owner, target.action.name).agent;
      return {
        agent:
          runtimeOverrides?.model === undefined
            ? baseAgent
            : withModelOverride(baseAgent, runtimeOverrides.model),
      };
    },
    ...(remoteRegistry !== undefined && { remote: remoteRegistry }),
    remoteAgentNames: () => [...(owner.remoteSubagents?.keys() ?? [])],
    resolveAction(callId, input) {
      const name = input.target;
      const common = { callId, input: agentActionInput(input), name };
      if (isCopy(owner, name)) {
        return {
          ...common,
          description: AGENT_TOOL_DESCRIPTION,
          kind: "subagent-call",
          nodeId: runtimeNodeId(owner.agent),
          subagentName: name,
        };
      }
      const remote = owner.remoteSubagents?.get(name);
      if (remote !== undefined) {
        return {
          ...common,
          description: remote.description,
          kind: "remote-agent-call",
          nodeId: subagentNodeId(name),
          remoteAgentName: name,
        };
      }
      const { agent, description } = declared(owner, name);
      return {
        ...common,
        description,
        kind: "subagent-call",
        nodeId: runtimeNodeId(agent),
        subagentName: name,
      };
    },
    async runtimeOverrides(name, model) {
      try {
        const withWindow =
          typeof model === "string"
            ? { model, modelContextWindowTokens: 200_000 }
            : typeof model === "object" && model !== null && "model" in model
              ? {
                  ...model,
                  modelContextWindowTokens:
                    (model as { readonly modelContextWindowTokens?: number })
                      .modelContextWindowTokens ?? 200_000,
                }
              : model;
        const selection = await resolveRuntimeModelSelection({
          durability: "durable",
          modelMetadata: async () => ({
            fetchedAt: null,
            kind: "eve-model-metadata",
            models: [],
            providerAliases: {},
            version: 1,
          }),
          selection: withWindow,
        });
        return { model: selection.reference };
      } catch (error) {
        if (error instanceof InvalidRuntimeModelSelectionError) {
          throw new NonRetryableError(
            `ctx.agent("${name}", { model }) could not resolve the model selection: ${toErrorMessage(error)}`,
          );
        }
        throw error;
      }
    },
    startTarget(action, isRootSession) {
      if (action.kind === "remote-agent-call") {
        const remote = owner.remoteSubagents?.get(action.remoteAgentName);
        if (remote === undefined) {
          throw new NonRetryableError(
            `Agent "${owner.agent.id}" has no remote agent "${action.name}".`,
          );
        }
        return { action, kind: "remote" };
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

function withModelOverride(
  agent: SessionAgent,
  model: NonNullable<NonNullable<Parameters<AgentRoster["childRuntime"]>[1]>["model"]>,
): SessionAgent {
  const override = codeModelDefinition({
    choose: () => ({
      model: model.id,
      ...(model.contextWindowTokens !== undefined && {
        modelContextWindowTokens: model.contextWindowTokens,
      }),
      ...(model.reasoning !== undefined && { reasoning: model.reasoning }),
    }),
    label: "override#model",
  });
  return {
    ...agent,
    reference: { id: `${agent.id}#model:${randomUUID()}`, kind: "runtime" },
    async definitions() {
      const defs = await agent.definitions();
      return [override, ...defs.filter((def) => def.id !== "model:agent")];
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
