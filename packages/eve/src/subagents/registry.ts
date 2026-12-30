import { ROOT_RUNTIME_AGENT_NODE_ID } from "#context/key-names.js";
import { RuntimeRegistry, RuntimeRegistryError } from "#internal/runtime-registry.js";
import { eveNamespaceReservation } from "#protocol/runtime-tools.js";
import type { PreparedRuntimeDelegationTool } from "#execution/session/prepared-runtime-tool.js";
import type {
  ResolvedDynamicSubagentDefinition,
  ResolvedRuntimeDelegationNode,
} from "#compiler/types.js";
import type { AgentToolExposure } from "#shared/agent-definition.js";
import type { JsonObject } from "#shared/json.js";
import { serializeInputSchema } from "#tools/schema.js";
import {
  AGENT_TOOL_DESCRIPTION,
  AGENT_TOOL_NAME,
  SUBAGENT_TOOL_INPUT_SCHEMA,
} from "#tools/framework/agent-contract.js";

export interface RuntimeRegisteredSubagent {
  readonly definition: ResolvedRuntimeDelegationNode;
  readonly prepared?: PreparedRuntimeDelegationTool;
}

export interface ResolvedDynamicSubagentResolver extends ResolvedDynamicSubagentDefinition {
  readonly kind: "subagent";
  readonly name: string;
  readonly nodeId: string;
  readonly tool?: AgentToolExposure;
}

export interface RuntimeSubagentRegistry {
  readonly dynamicNodeIds: ReadonlySet<string>;
  readonly dynamicResolvers: readonly ResolvedDynamicSubagentResolver[];
  readonly preparedTools: readonly PreparedRuntimeDelegationTool[];
  readonly subagentsByName: ReadonlyMap<string, RuntimeRegisteredSubagent>;
  readonly subagentsByNodeId: ReadonlyMap<string, RuntimeRegisteredSubagent>;
}

const SUBAGENT_TOOL_INPUT_JSON_SCHEMA = serializeInputSchema(SUBAGENT_TOOL_INPUT_SCHEMA);

export function findStaticAgentTarget(
  registry: RuntimeSubagentRegistry,
  name: string,
  isRoot: boolean,
) {
  if (isRoot && name === AGENT_TOOL_NAME) {
    return {
      description: AGENT_TOOL_DESCRIPTION,
      kind: "subagent" as const,
      name,
      nodeId: ROOT_RUNTIME_AGENT_NODE_ID,
    };
  }
  return registry.subagentsByName.get(name)?.definition;
}

export function createRuntimeSubagentRegistry(input: {
  readonly disabledToolNames?: readonly string[];
  readonly reservedToolNames?: readonly string[];
  readonly subagents: readonly ResolvedRuntimeDelegationNode[];
}): RuntimeSubagentRegistry {
  const preparedTools: PreparedRuntimeDelegationTool[] = [];
  const dynamicNodeIds = new Set<string>();
  const dynamicResolvers: ResolvedDynamicSubagentResolver[] = [];
  const registry = new RuntimeRegistry<RuntimeRegisteredSubagent>("subagent");
  const reservedToolNames = new Set(input.reservedToolNames ?? []);
  const disabledToolNames = new Set(input.disabledToolNames ?? []);
  const subagentsByNodeId = new Map<string, RuntimeRegisteredSubagent>();

  for (const subagentDefinition of input.subagents) {
    const location = {
      logicalPath: subagentDefinition.logicalPath,
      sourceId: subagentDefinition.sourceId,
    };

    if (subagentsByNodeId.has(subagentDefinition.nodeId)) {
      throw new RuntimeRegistryError(
        "subagent",
        `Found multiple runtime subagents mapped to node id "${subagentDefinition.nodeId}".`,
        { ...location, entryName: subagentDefinition.name },
      );
    }

    let registeredSubagent: RuntimeRegisteredSubagent;
    const dynamic = subagentDefinition.kind === "subagent" ? subagentDefinition.dynamic : undefined;
    if (dynamic === undefined) {
      const prepared = createPreparedRuntimeSubagentTool(
        subagentDefinition,
        SUBAGENT_TOOL_INPUT_JSON_SCHEMA,
      );
      registeredSubagent = {
        definition: subagentDefinition,
        prepared,
      };
      registry.register(subagentDefinition.name, registeredSubagent, {
        location,
        duplicateMessage: duplicateSubagentMessage(subagentDefinition.name),
      });
      const modelVisible =
        subagentDefinition.tool !== false && !disabledToolNames.has(subagentDefinition.name);
      const reservation = eveNamespaceReservation(subagentDefinition.name);
      if (reservation !== undefined) {
        throw new RuntimeRegistryError(
          "subagent",
          `Subagent "${subagentDefinition.logicalPath}" uses the reserved name "${subagentDefinition.name}". Rename its path; ${reservation}.`,
          { ...location, entryName: subagentDefinition.name },
        );
      }
      if (modelVisible && reservedToolNames.has(subagentDefinition.name)) {
        throw new RuntimeRegistryError(
          "subagent",
          `Subagent "${subagentDefinition.name}" collides with another runtime-visible tool name.`,
          { ...location, entryName: subagentDefinition.name },
        );
      }
      if (modelVisible) preparedTools.push(prepared);
    } else {
      dynamicNodeIds.add(subagentDefinition.nodeId);
      dynamicResolvers.push({
        ...dynamic,
        kind: "subagent",
        logicalPath: subagentDefinition.logicalPath,
        name: subagentDefinition.name,
        nodeId: subagentDefinition.nodeId,
        sourceId: subagentDefinition.sourceId,
        sourceKind: "module",
        tool: disabledToolNames.has(subagentDefinition.name) ? false : undefined,
      });
      registeredSubagent = {
        definition: subagentDefinition,
      };
    }
    subagentsByNodeId.set(subagentDefinition.nodeId, registeredSubagent);
  }
  assertUniqueDynamicSubagentNames(dynamicResolvers, registry.asMap());

  return {
    dynamicNodeIds,
    dynamicResolvers,
    preparedTools,
    subagentsByName: registry.asMap(),
    subagentsByNodeId,
  };
}

export function createPreparedRuntimeSubagentTool(
  definition: ResolvedRuntimeDelegationNode,
  inputSchema: JsonObject = SUBAGENT_TOOL_INPUT_JSON_SCHEMA,
): PreparedRuntimeDelegationTool {
  if (definition.description === undefined) {
    throw new Error(`Static subagent "${definition.name}" is missing a description.`);
  }
  return {
    behavior: {
      availability: [],
      handling: {
        kind: "dispatch",
        target:
          definition.kind === "remote"
            ? {
                kind: "remote-agent-call",
                nodeId: definition.nodeId,
                remoteAgentName: definition.name,
              }
            : {
                kind: "subagent-call",
                nodeId: definition.nodeId,
                subagentName: definition.name,
              },
      },
    },
    deferred: definition.tool === "deferred" || undefined,
    description: definition.description,
    inputSchema,
    kind: definition.kind,
    logicalPath: definition.logicalPath,
    name: definition.name,
    nodeId: definition.nodeId,
    sourceId: definition.sourceId,
  };
}

function duplicateSubagentMessage(name: string): string {
  return `Found multiple subagents named "${name}". Subagent names must be unique at runtime.`;
}

function assertUniqueDynamicSubagentNames(
  dynamicResolvers: readonly ResolvedDynamicSubagentResolver[],
  subagentsByName: ReadonlyMap<string, unknown>,
): void {
  const names = new Set(subagentsByName.keys());
  for (const { logicalPath, name, sourceId } of dynamicResolvers) {
    if (names.has(name)) {
      throw new RuntimeRegistryError("subagent", duplicateSubagentMessage(name), {
        entryName: name,
        logicalPath,
        sourceId,
      });
    }
    names.add(name);
  }
}
