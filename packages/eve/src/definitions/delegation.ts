import type { DynamicContext } from "#dynamic/definition.js";
import { createPreparedWorkflowToolHarnessDefinition } from "#execution/tools/workflow/harness-definition.js";
import type { AgentDefinition } from "#public/definitions/agent.js";
import { eveNamespaceReservation } from "#protocol/runtime-tools.js";
import { ROOT_RUNTIME_AGENT_NODE_ID } from "#runtime/graph.js";
import type { RemoteAgentDefinition } from "#public/definitions/remote-agent.js";
import type { SessionAgent } from "#runtime/sessions/session-agent.js";
import type { PreparedRuntimeTool } from "#runtime/sessions/turn.js";
import { createPreparedRuntimeSubagentTool } from "#runtime/subagents/registry.js";
import {
  AGENT_TOOL_DESCRIPTION,
  AGENT_TOOL_NAME,
  SUBAGENT_TOOL_INPUT_SCHEMA,
} from "#tools/framework/agent-contract.js";
import { serializeInputSchema } from "#tools/schema.js";
import { authoredEvaluate, type Definition } from "./definition.js";
import { toolEntries } from "./tools.js";

const CODE_SOURCE_ID = "code:agent";

export function subagentNodeId(name: string): string {
  return `subagents/${name}`;
}

export function subagentDefinitionOf(
  name: string,
  agent: SessionAgent,
  options: { readonly deferred?: boolean } = {},
): Definition {
  const reservation = eveNamespaceReservation(name);
  if (reservation !== undefined) {
    throw new Error(`Subagent "${name}" uses a reserved name. ${reservation}; rename it.`);
  }
  const { description } = agent;
  if (description === undefined || description.trim() === "") {
    throw new Error(
      `Subagent "${name}" needs a description, which the parent's model reads to delegate to it: defineAgent({ description, ... }).`,
    );
  }
  const logicalPath = `subagents/${name}/agent.ts`;
  const tool = createPreparedWorkflowToolHarnessDefinition(
    createPreparedRuntimeSubagentTool({
      ...(options.deferred === true && { tool: "deferred" as const }),
      description,
      kind: "subagent",
      logicalPath,
      name,
      nodeId: subagentNodeId(name),
      sourceId: CODE_SOURCE_ID,
      sourceKind: "module",
    }),
  );
  const id = `subagent:${subagentNodeId(name)}`;
  return {
    contribute: () => ({ tools: () => ({ entries: toolEntries([tool], id) }) }),
    id,
    label: logicalPath,
    resources: { subagent: { agent, description, name } },
  };
}

export function remoteSubagentDefinitionOf(
  name: string,
  remote: RemoteAgentDefinition,
  options: { readonly deferred?: boolean; readonly hidden?: boolean } = {},
): Definition {
  const reservation = eveNamespaceReservation(name);
  if (reservation !== undefined) {
    throw new Error(`Subagent "${name}" uses a reserved name. ${reservation}; rename it.`);
  }
  const logicalPath = `subagents/${name}.ts`;
  const id = `subagent:${subagentNodeId(name)}`;
  if (options.hidden === true) {
    return {
      contribute: () => ({}),
      id,
      label: logicalPath,
      resources: { remoteSubagent: { description: remote.description, name, remote } },
    };
  }
  const tool = createPreparedWorkflowToolHarnessDefinition(
    createPreparedRuntimeSubagentTool({
      ...(options.deferred === true && { tool: "deferred" as const }),
      description: remote.description,
      kind: "remote",
      logicalPath,
      name,
      nodeId: subagentNodeId(name),
      path: remote.path,
      sourceId: CODE_SOURCE_ID,
      sourceKind: "module",
      url: typeof remote.url === "string" ? remote.url : "",
    }),
  );
  return {
    contribute: () => ({ tools: () => ({ entries: toolEntries([tool], id) }) }),
    id,
    label: logicalPath,
    resources: { remoteSubagent: { description: remote.description, name, remote } },
  };
}

export function hiddenSubagentDefinitionOf(name: string, agent: SessionAgent): Definition {
  const id = `subagent:${subagentNodeId(name)}`;
  return {
    contribute: () => ({}),
    id,
    label: `subagents/${name}/agent.ts`,
    resources: { subagent: { agent, description: agent.description ?? name, name } },
  };
}

export function dynamicSubagentDefinitionOf(
  name: string,
  agent: SessionAgent,
  evaluate: (ctx: DynamicContext) => Promise<AgentDefinition | null> | AgentDefinition | null,
): Definition {
  const reservation = eveNamespaceReservation(name);
  if (reservation !== undefined) {
    throw new Error(`Subagent "${name}" uses a reserved name. ${reservation}; rename it.`);
  }
  const logicalPath = `subagents/${name}/agent.ts`;
  const id = `subagent:${subagentNodeId(name)}`;
  const evalFn = authoredEvaluate(evaluate);
  return {
    contribute: (ctx) => ({
      tools: async () => {
        const kept = await ctx.keep(async (evaluation) => {
          const resolved = (await evalFn(evaluation)) as AgentDefinition | null | undefined;
          if (resolved == null || resolved.tool === false) return { value: null };
          const description = resolved.description?.trim() || name;
          return {
            value: resolved.tool === "deferred" ? { deferred: true, description } : description,
          };
        });
        const keptValue = kept?.value;
        if (keptValue == null) return { entries: new Map() };
        const description =
          typeof keptValue === "string"
            ? keptValue
            : (keptValue as { readonly description: string }).description;
        const deferred =
          typeof keptValue === "object" &&
          (keptValue as { readonly deferred?: boolean }).deferred === true;
        const tool = createPreparedWorkflowToolHarnessDefinition(
          createPreparedRuntimeSubagentTool({
            ...(deferred && { tool: "deferred" as const }),
            description,
            kind: "subagent",
            logicalPath,
            name,
            nodeId: subagentNodeId(name),
            sourceId: CODE_SOURCE_ID,
            sourceKind: "module",
          }),
        );
        return { entries: toolEntries([tool], id) };
      },
    }),
    id,
    label: logicalPath,
    resources: { subagent: { agent, description: name, name } },
  };
}

const SELF_AGENT_TOOL: PreparedRuntimeTool = {
  behavior: {
    availability: ["root-session"],
    handling: {
      kind: "dispatch",
      target: {
        kind: "self-agent-call",
        nodeId: ROOT_RUNTIME_AGENT_NODE_ID,
        subagentName: AGENT_TOOL_NAME,
      },
    },
  },
  description: AGENT_TOOL_DESCRIPTION,
  inputSchema: serializeInputSchema(SUBAGENT_TOOL_INPUT_SCHEMA),
  kind: "authored-tool",
  logicalPath: "tools/agent.ts",
  name: AGENT_TOOL_NAME,
  owner: { feature: "eve:root-defaults", kind: "framework" },
  rootOnly: true,
  sourceId: CODE_SOURCE_ID,
};

export const selfAgentToolDefinition: Definition = {
  contribute: () => ({
    tools: () => ({
      entries: toolEntries(
        [createPreparedWorkflowToolHarnessDefinition(SELF_AGENT_TOOL)],
        "tool::agent",
      ),
    }),
  }),
  id: "tool::agent",
  label: "tools/agent.ts",
};
