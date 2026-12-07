import type {
  CompiledAgentManifest,
  CompiledAgentNodeManifest,
  CompiledAgentResources,
  CompiledRemoteAgentNode,
  CompiledSubagentNode,
} from "#compiler/manifest.js";
import { ROOT_COMPILED_AGENT_NODE_ID } from "#compiler/manifest.js";
import type { CompiledModuleMap } from "#compiler/module-map.js";
import { validateCompiledModuleMap } from "#compiler/validate-artifact.js";
import type { HeadersValue } from "#client/types.js";
import { expectObjectRecord } from "#internal/authored-module.js";
import {
  assembleRuntimeAgentNode,
  attachInheritedSandboxWorkspaceResources,
  type ResolvedAgentGraphBundle,
  ROOT_RUNTIME_AGENT_NODE_ID,
} from "#runtime/graph.js";
import { disabledToolNames, resolveAgent } from "#runtime/resolve-agent.js";
import { resolveDynamicDefinition } from "#runtime/resolve-definition.js";
import { loadResolvedModuleExport } from "#runtime/resolve-helpers.js";
import type {
  ResolvedRuntimeDelegationNode,
  ResolvedScheduleCollection,
  ResolvedRuntimeRemoteAgentNode,
  ResolvedRuntimeSubagentNode,
} from "#runtime/types.js";

class ResolveRuntimeAgentGraphError extends Error {
  readonly logicalPath?: string;
  readonly nodeId?: string;
  readonly sourceId?: string;

  constructor(
    message: string,
    input: { logicalPath?: string; nodeId?: string; sourceId?: string } = {},
  ) {
    super(message);
    this.name = "ResolveRuntimeAgentGraphError";
    if (input.logicalPath !== undefined) this.logicalPath = input.logicalPath;
    if (input.nodeId !== undefined) this.nodeId = input.nodeId;
    if (input.sourceId !== undefined) this.sourceId = input.sourceId;
  }
}

export async function resolveRuntimeAgentGraph(input: {
  hostScheduleCollections?: ReadonlyMap<string, ResolvedScheduleCollection>;
  inlineLiveModels?: boolean;
  manifest: CompiledAgentManifest;
  moduleMap: CompiledModuleMap;
}): Promise<ResolvedAgentGraphBundle> {
  validateCompiledModuleMap(input.manifest, input.moduleMap);
  const nodesByNodeId = new Map<string, ResolvedAgentGraphBundle["root"]>();
  const childNodeIdsByParentNodeId = new Map<string, string[]>();
  const subagentNodesById = new Map<string, CompiledSubagentNode>();
  for (const subagent of input.manifest.subagents) {
    subagentNodesById.set(subagent.nodeId, subagent);
    const list = childNodeIdsByParentNodeId.get(subagent.parentNodeId);
    if (list === undefined)
      childNodeIdsByParentNodeId.set(subagent.parentNodeId, [subagent.nodeId]);
    else list.push(subagent.nodeId);
  }
  const root = await resolveRuntimeAgentNode({
    childNodeIdsByParentNodeId,
    hostScheduleCollections: input.hostScheduleCollections,
    inlineLiveModels: input.inlineLiveModels,
    manifest: input.manifest,
    moduleMap: input.moduleMap,
    nodeId: ROOT_COMPILED_AGENT_NODE_ID,
    nodesByNodeId,
    subagentNodesById,
  });
  attachInheritedSandboxWorkspaceResources({
    nodesByNodeId,
    parentNodeIdByChildNodeId: new Map(
      input.manifest.subagents.map((subagent) => [subagent.nodeId, subagent.parentNodeId]),
    ),
    toNodeId: toRuntimeNodeId,
    wrapError: (message, nodeId) => new ResolveRuntimeAgentGraphError(message, { nodeId }),
  });
  return { nodesByNodeId, root };
}

interface ResolveNodeContext {
  readonly childNodeIdsByParentNodeId: ReadonlyMap<string, readonly string[]>;
  readonly hostScheduleCollections?: ReadonlyMap<string, ResolvedScheduleCollection>;
  readonly inlineLiveModels?: boolean;
  readonly moduleMap: CompiledModuleMap;
  readonly nodesByNodeId: Map<string, ResolvedAgentGraphBundle["root"]>;
  readonly subagentNodesById: ReadonlyMap<string, CompiledSubagentNode>;
}

async function resolveRuntimeAgentNode(
  input: ResolveNodeContext & {
    readonly agentId?: string;
    readonly manifest: CompiledAgentNodeManifest | CompiledAgentResources;
    readonly nodeId: string;
    readonly sourceId?: string;
  },
): Promise<ResolvedAgentGraphBundle["root"]> {
  const nodeId = toRuntimeNodeId(input.nodeId);
  if (input.nodesByNodeId.has(nodeId)) {
    throw new ResolveRuntimeAgentGraphError(
      `Found multiple runtime agent nodes for node id "${nodeId}".`,
      { nodeId, sourceId: input.sourceId },
    );
  }
  const agent = await resolveAgent({
    hostScheduleCollections: input.hostScheduleCollections,
    inlineLiveModels: input.inlineLiveModels,
    manifest: input.manifest,
    moduleMap: input.moduleMap,
    nodeId: input.nodeId,
  });
  const subagents: ResolvedRuntimeDelegationNode[] = [];
  for (const childNodeId of input.childNodeIdsByParentNodeId.get(input.nodeId) ?? []) {
    const sourceRef = input.subagentNodesById.get(childNodeId);
    if (sourceRef === undefined) {
      throw new ResolveRuntimeAgentGraphError(
        `Missing compiled subagent node "${childNodeId}" while resolving runtime subagents.`,
        { nodeId, sourceId: childNodeId },
      );
    }
    subagents.push(await resolveRuntimeSubagent(input, sourceRef));
  }
  for (const remoteAgent of input.manifest.remoteAgents) {
    subagents.push(
      await resolveRuntimeRemoteAgent({
        moduleMap: input.moduleMap,
        nodeScopeId: input.nodeId,
        sourceRef: remoteAgent,
      }),
    );
  }
  const node = await assembleRuntimeAgentNode({
    agent,
    agentId: input.agentId,
    disabledToolNames: disabledToolNames(input.manifest),
    nodeId,
    sourceId: input.sourceId,
    subagents,
  });
  input.nodesByNodeId.set(nodeId, node);
  return node;
}

async function resolveRuntimeSubagent(
  ctx: ResolveNodeContext,
  sourceRef: CompiledSubagentNode,
): Promise<ResolvedRuntimeSubagentNode> {
  const variant =
    sourceRef.configResolver === undefined
      ? { description: sourceRef.description, tool: sourceRef.agent.config.tool }
      : {
          dynamic: await resolveDynamicDefinition(sourceRef.configResolver, {
            kindLabel: "dynamic subagent",
            moduleMap: ctx.moduleMap,
            nodeId: sourceRef.nodeId,
          }),
        };
  await resolveRuntimeAgentNode({
    ...ctx,
    agentId: sourceRef.name,
    manifest: sourceRef.agent,
    nodeId: sourceRef.nodeId,
    sourceId: sourceRef.sourceId,
  });
  return {
    ...variant,
    kind: "subagent",
    logicalPath: sourceRef.logicalPath,
    name: sourceRef.name,
    nodeId: toRuntimeNodeId(sourceRef.nodeId),
    sourceId: sourceRef.sourceId,
    sourceKind: "module",
  };
}

async function resolveRuntimeRemoteAgent(input: {
  readonly moduleMap: CompiledModuleMap;
  readonly nodeScopeId: string;
  readonly sourceRef: CompiledRemoteAgentNode;
}): Promise<ResolvedRuntimeRemoteAgentNode> {
  const resolvedExportValue = await loadResolvedModuleExport({
    definition: input.sourceRef,
    kindLabel: "remote agent",
    moduleMap: input.moduleMap,
    nodeId: input.nodeScopeId,
  });
  const record = expectObjectRecord(
    resolvedExportValue,
    `Expected remote agent source "${input.sourceRef.logicalPath}" to export an object.`,
  );
  const url = await resolveRemoteAgentUrl(
    input.sourceRef.url,
    input.sourceRef.logicalPath,
    record.url,
  );
  const headers = resolveRemoteAgentHeaders(record.headers);
  return {
    ...(typeof record.auth === "function" && {
      auth: record.auth as ResolvedRuntimeRemoteAgentNode["auth"],
    }),
    description: input.sourceRef.description,
    ...(record.forwardPrincipal === true && { forwardPrincipal: true }),
    ...(headers !== undefined && { headers }),
    kind: "remote",
    logicalPath: input.sourceRef.logicalPath,
    name: input.sourceRef.name,
    nodeId: toRuntimeNodeId(input.sourceRef.nodeId),
    path: input.sourceRef.path,
    sourceId: input.sourceRef.sourceId,
    sourceKind: "module",
    tool: input.sourceRef.tool,
    url,
  };
}

async function resolveRemoteAgentUrl(
  bakedUrl: string | undefined,
  logicalPath: string,
  resolvedUrl: unknown,
): Promise<string> {
  if (typeof resolvedUrl === "function") {
    const value = await (resolvedUrl as () => string | Promise<string>)();
    if (typeof value !== "string" || value.trim().length === 0) {
      throw new ResolveRuntimeAgentGraphError(
        `Remote agent "${logicalPath}" url() must return a non-empty string.`,
        { logicalPath },
      );
    }
    return value.trim();
  }
  if (typeof bakedUrl === "string" && bakedUrl.length > 0) return bakedUrl;
  throw new ResolveRuntimeAgentGraphError(`Remote agent "${logicalPath}" has no url.`, {
    logicalPath,
  });
}

function resolveRemoteAgentHeaders(value: unknown): HeadersValue | undefined {
  if (typeof value === "function") return value as HeadersValue;
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const headers: Record<string, string> = {};
  for (const [k, v] of Object.entries(value)) {
    if (typeof v === "string") headers[k] = v;
  }
  return headers;
}

function toRuntimeNodeId(nodeId: string): string {
  return nodeId === ROOT_COMPILED_AGENT_NODE_ID ? ROOT_RUNTIME_AGENT_NODE_ID : nodeId;
}
