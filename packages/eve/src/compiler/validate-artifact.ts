import {
  normalizeRoutePattern,
  routePatternsOverlap,
  routesOverlap,
} from "#compiler/channel-route-plan.js";
import {
  ROOT_COMPILED_AGENT_NODE_ID,
  type CompiledAgentManifest,
  type CompiledAgentNodeManifest,
  type CompiledAgentResources,
  type CompiledSubagentNode,
} from "#compiler/manifest.js";
import {
  collectRuntimeModuleBindingsForManifest,
  type CompiledModuleMap,
} from "#compiler/module-map-schema.js";
import type { CompiledModuleBinding } from "#compiler/source-graph.js";
import {
  findReservedEveNamespaceCollision,
  HOST_HTTP_INVENTORY,
  isRootEveChannel,
} from "#framework/host-inventory.js";

type CompiledNode = CompiledAgentNodeManifest | CompiledAgentResources;

export function validateCompiledAgentManifest(manifest: CompiledAgentManifest): void {
  const nodes = new Map<string, CompiledNode>([[ROOT_COMPILED_AGENT_NODE_ID, manifest]]);
  const parentByNodeId = new Map<string, string>();
  for (const subagent of manifest.subagents) {
    if (nodes.has(subagent.nodeId)) fail(`subagent node id "${subagent.nodeId}" is duplicated`);
    nodes.set(subagent.nodeId, subagent.agent);
    parentByNodeId.set(subagent.nodeId, subagent.parentNodeId);
    validateSubagentRecord(subagent);
  }
  for (const subagent of manifest.subagents) {
    if (!nodes.has(subagent.parentNodeId)) {
      fail(`subagent node "${subagent.nodeId}" has missing parent "${subagent.parentNodeId}"`);
    }
    const lineage = new Set<string>();
    let id = subagent.nodeId;
    while (id !== ROOT_COMPILED_AGENT_NODE_ID) {
      if (lineage.has(id)) fail(`subagent graph contains a cycle at node "${id}"`);
      lineage.add(id);
      const parent = parentByNodeId.get(id);
      if (parent === undefined)
        fail(`subagent node "${subagent.nodeId}" is not reachable from the root`);
      id = parent;
    }
  }

  validateCompiledAgentResources(manifest, {
    activeResourceSourceIds: manifest.subagents
      .filter((n) => n.parentNodeId === ROOT_COMPILED_AGENT_NODE_ID)
      .map((n) => n.sourceId),
  });
  for (const subagent of manifest.subagents) {
    validateCompiledAgentResources(subagent.agent, {
      activeResourceSourceIds: manifest.subagents
        .filter((n) => n.parentNodeId === subagent.nodeId)
        .map((n) => n.sourceId),
      additionalModuleSources:
        subagent.configResolver === undefined ? [] : [subagent.configResolver],
    });
  }
  for (const [nodeId, node] of nodes) {
    validateUniqueIdentities(
      [
        ...node.tools.map((t) => ({ identity: t.name, kind: "tool" })),
        ...node.remoteAgents.map((a) => ({ identity: a.name, kind: "remote agent" })),
        ...manifest.subagents
          .filter((a) => a.parentNodeId === nodeId)
          .map((a) => ({ identity: a.name, kind: "local agent" })),
      ],
      "tool and subagent public name",
    );
  }
}

export function validateCompiledModuleMap(
  manifest: CompiledAgentManifest,
  moduleMap: CompiledModuleMap,
): void {
  const expected = new Map<string, Set<string>>([
    ["__root__", new Set(collectRuntimeModuleBindingsForManifest(manifest).map((b) => b.sourceId))],
    ...manifest.subagents.map(
      (s) =>
        [
          s.nodeId,
          new Set(collectRuntimeModuleBindingsForManifest(s.agent).map((b) => b.sourceId)),
        ] as const,
    ),
  ]);
  const actualNodeIds = Object.keys(moduleMap.nodes);
  if (actualNodeIds.length !== expected.size || actualNodeIds.some((id) => !expected.has(id))) {
    fail("compiled module map node set does not match the manifest");
  }
  for (const [nodeId, sourceIds] of expected) {
    const actual = moduleMap.nodes[nodeId];
    if (actual === undefined) fail(`compiled module map node "${nodeId}" is missing`);
    const actualIds = Object.keys(actual.modules);
    if (actualIds.length !== sourceIds.size || actualIds.some((id) => !sourceIds.has(id))) {
      fail(`compiled module map sources for node "${nodeId}" do not match its bindings`);
    }
  }
}

export function validateCompiledAgentResources(
  node: CompiledNode,
  options: {
    readonly additionalModuleSources?: readonly {
      readonly logicalPath: string;
      readonly sourceId: string;
    }[];
    readonly activeResourceSourceIds?: readonly string[];
    readonly allowUnknownResourceWinners?: boolean;
  } = {},
): void {
  validateUniqueIdentities(
    node.tools.map((e) => ({ identity: e.name, kind: "tool" })),
    "tool name",
  );
  validateUniqueIdentities(
    node.skills.map((e) => ({ identity: e.name, kind: "skill" })),
    "skill name",
  );
  validateUniqueIdentities(
    node.instructions.map((e) => ({ identity: e.name, kind: "instructions" })),
    "instructions name",
  );
  validateUniqueIdentities(
    node.connections.map((e) => ({ identity: e.connectionName, kind: "connection" })),
    "connection name",
  );
  validateUniqueIdentities(
    node.definitions.map(({ kind, slug }) => ({ identity: `${kind} ${slug}`, kind })),
    "definition",
  );
  validateUniqueIdentities(
    node.schedules.map((e) => ({ identity: e.name, kind: "schedule" })),
    "schedule name",
  );
  validateUniqueIdentities(
    node.scheduleCollections.map((e) => ({ identity: e.name, kind: "schedule collection" })),
    "schedule collection name",
  );

  const referenced = collectReferencedModuleSources(node);
  for (const s of options.additionalModuleSources ?? []) {
    referenced.set(s.sourceId, { logicalPath: s.logicalPath });
  }
  for (const [sourceId, ref] of referenced) {
    const binding = node.bindings[sourceId];
    if (binding === undefined) fail(`module source "${sourceId}" has no compiled binding`);
    validateBinding(sourceId, ref.logicalPath, binding);
  }
  for (const sourceId of Object.keys(node.bindings)) {
    if (!referenced.has(sourceId))
      fail(`compiled binding "${sourceId}" is not referenced by its node manifest`);
  }

  const activeIds = new Set([
    ...referenced.keys(),
    ...node.instructions.filter((v) => v.sourceKind !== "module").map((v) => v.sourceId),
    ...node.skills.filter((v) => v.sourceKind !== "module").map((v) => v.sourceId),
    ...node.schedules.filter((v) => v.sourceKind !== "module").map((v) => v.sourceId),
    ...node.sandboxWorkspaces.map((v) => v.sourceId),
    ...node.remoteAgents.map((r) => r.sourceId),
    ...(options.activeResourceSourceIds ?? []),
  ]);
  const disabledIds = new Set<string>();
  for (const entry of node.sourceComposition.entries) {
    if (entry.kind === "disabled") {
      if (disabledIds.has(entry.source.sourceId)) {
        fail(`disabled composition source "${entry.source.sourceId}" is duplicated`);
      }
      disabledIds.add(entry.source.sourceId);
      if (node.bindings[entry.source.sourceId] !== undefined) {
        fail(`disabled source "${entry.source.sourceId}" retains an active binding`);
      }
      continue;
    }
    if (
      !activeIds.has(entry.winnerSourceId) &&
      !disabledIds.has(entry.winnerSourceId) &&
      !node.sourceComposition.entries.some(
        (c) => c.kind === "disabled" && c.source.sourceId === entry.winnerSourceId,
      ) &&
      options.allowUnknownResourceWinners !== true
    ) {
      fail(
        `shadowed source "${entry.source.sourceId}" has dangling winner "${entry.winnerSourceId}"`,
      );
    }
  }
  validateChannelRoutePlan(node);
  for (const remote of node.remoteAgents) {
    validateBinding(remote.sourceId, remote.logicalPath, remote.binding);
    if (remote.parentNodeId.length === 0) fail(`remote agent "${remote.sourceId}" has no parent`);
  }
}

function validateSubagentRecord(subagent: CompiledSubagentNode): void {
  if (subagent.name === "agent")
    fail('subagent name "agent" is reserved for the built-in root-copy target');
  if (subagent.backing.kind !== "resource" || subagent.backing.sourcePath.length === 0) {
    fail(`subagent "${subagent.nodeId}" has no physical resource backing`);
  }
  if (subagent.parentNodeId.length === 0) fail(`subagent "${subagent.nodeId}" has no parent`);
  if (subagent.configResolver !== undefined) {
    const binding = subagent.agent.bindings[subagent.configResolver.sourceId];
    if (binding === undefined)
      fail(`dynamic subagent "${subagent.nodeId}" config resolver has no binding`);
    validateBinding(subagent.configResolver.sourceId, subagent.configResolver.logicalPath, binding);
  }
}

function validateBinding(
  sourceId: string,
  logicalPath: string,
  binding: CompiledModuleBinding,
): void {
  if (!binding.usage.compile && !binding.usage.runtimeEntry) {
    fail(`compiled binding "${sourceId}" has no compile or runtime usage`);
  }
  if (binding.logicalPath !== logicalPath) {
    fail(`compiled binding "${sourceId}" targets "${binding.logicalPath}", not "${logicalPath}"`);
  }
  if (
    binding.owner.kind === "extension" &&
    binding.backing.kind === "filesystem" &&
    binding.backing.extensionScope === undefined
  ) {
    fail(`extension-owned filesystem binding "${sourceId}" has no extension scope`);
  }
}

function collectReferencedModuleSources(
  node: CompiledNode,
): Map<string, { readonly logicalPath: string }> {
  const sources = new Map<string, { readonly logicalPath: string }>();
  const add = (s: { readonly sourceId: string; readonly logicalPath: string }) => {
    const existing = sources.get(s.sourceId);
    if (existing !== undefined && existing.logicalPath !== s.logicalPath) {
      fail(`module source "${s.sourceId}" is referenced with two logical paths`);
    }
    sources.set(s.sourceId, { logicalPath: s.logicalPath });
  };
  if ("config" in node) {
    add(node.config.source);
    if (node.config.model?.source !== undefined) add(node.config.model.source);
    if (node.config.dynamicModel !== undefined) add(node.config.dynamicModel);
  }
  for (const r of node.channelRoutes.effective) add(r);
  for (const r of node.channelRoutes.shadowed)
    if (r.source.backing.kind !== "resource") add(r.source);
  for (const v of [
    ...node.connections,
    ...node.definitions,
    ...node.tools,
    ...node.scheduleCollections,
    node.sandbox,
  ])
    add(v);
  for (const v of [...node.instructions, ...node.skills, ...node.schedules]) {
    if (v.sourceKind === "module") add(v);
  }
  for (const m of node.extensionMounts)
    add({ logicalPath: m.mountLogicalPath, sourceId: m.mountSourceId });
  return sources;
}

function validateChannelRoutePlan(node: CompiledNode): void {
  const effectiveKeys = new Set<string>();
  const effectiveSourceIds = new Set<string>();
  for (const route of node.channelRoutes.effective) {
    const key = `${route.method} ${normalizeRoutePattern(route.urlPath)}`;
    if (effectiveKeys.has(key)) fail(`effective channel route "${key}" is duplicated`);
    effectiveKeys.add(key);
    effectiveSourceIds.add(route.sourceId);
    const binding = node.bindings[route.sourceId];
    if (binding === undefined)
      fail(`effective channel route source "${route.sourceId}" has no binding`);
    if (HOST_HTTP_INVENTORY.some((host) => routesOverlap(route, host))) {
      fail(`effective route ${route.method} ${route.urlPath} overlaps reserved host route`);
    }
    if (
      findReservedEveNamespaceCollision(route.urlPath, {
        allowEveProtocol: isRootEveChannel(route, binding.owner.kind),
      }) !== undefined
    ) {
      fail(`effective route ${route.method} ${route.urlPath} overlaps reserved eve namespace`);
    }
  }
  for (const route of node.channelRoutes.shadowed) {
    if (!effectiveSourceIds.has(route.winnerSourceId)) {
      fail(`shadowed channel route has dangling winner "${route.winnerSourceId}"`);
    }
  }
  const preflightKeys = new Set<string>();
  for (const preflight of node.channelRoutes.preflight) {
    const key = normalizeRoutePattern(preflight.urlPath);
    if (preflightKeys.has(key)) fail(`generated preflight "${key}" is duplicated`);
    preflightKeys.add(key);
    if (preflight.sourceIds.length === 0) fail(`generated preflight "${key}" has no causes`);
    for (const sourceId of preflight.sourceIds) {
      const cause = node.channelRoutes.effective.find(
        (r) =>
          r.sourceId === sourceId &&
          r.cors !== undefined &&
          r.method !== "WEBSOCKET" &&
          routePatternsOverlap(r.urlPath, preflight.urlPath),
      );
      if (cause === undefined) fail(`generated preflight "${key}" has invalid cause "${sourceId}"`);
    }
  }
}

function validateUniqueIdentities(
  entries: readonly { readonly identity: string; readonly kind: string }[],
  label: string,
): void {
  const seen = new Map<string, string>();
  for (const entry of entries) {
    const existing = seen.get(entry.identity);
    if (existing !== undefined) {
      fail(`${label} "${entry.identity}" is shared by ${existing} and ${entry.kind}`);
    }
    seen.set(entry.identity, entry.kind);
  }
}

function fail(message: string): never {
  throw new Error(`Invalid compiled eve artifact: ${message}.`);
}
