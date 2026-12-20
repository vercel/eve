import {
  assertStaticConnectionOwnership,
  assertSubscriptionSourceNamesDistinct,
} from "#shared/connection-ownership.js";
import {
  disabledToolNames,
  type BuildGraphInput,
  type BundledAgentEntry,
  type ChannelRouteDescriptor,
  type ChannelRoutePlan,
  type HostBuildMetadata,
} from "#shared/host-metadata.js";
import { type AgentSourceOwner, type ProgrammaticModuleNamespace } from "#shared/agent-source.js";
import { type DiscoverDiagnosticsSummary } from "#discover/diagnostics.js";
import {
  expectObjectRecord,
  getAuthoredModuleExport,
  materializeAuthoredModuleExport,
} from "#internal/authored-module.js";
import {
  assembleRuntimeAgentNode,
  attachInheritedSandboxWorkspaceResources,
  type ResolvedAgentGraphBundle,
  type ResolvedRuntimeAgentNode,
} from "#compiler/resolve/graph.js";
import {
  type ResolvedAgent,
  type ResolvedAgentDefinition,
  type ResolvedChannelDefinition,
  type ResolvedConnectionDefinition,
  type ResolvedDefinition,
  type ResolvedInstructionsDefinition,
  type ResolvedRuntimeDelegationNode,
  type ResolvedRuntimeSubagentNode,
  type ResolvedSandboxDefinition,
  type ResolvedScheduleCollection,
  type ResolvedScheduleDefinition,
  type ResolvedSkillDefinition,
  type ResolvedToolDefinition,
  type WorkspaceResourceRoot,
} from "#compiler/types.js";
import { ROOT_COMPILED_AGENT_NODE_ID } from "#shared/agent-node-id.js";
import { toErrorMessage } from "#shared/errors.js";
import { isScheduleCollectionDefinition } from "#shared/schedule-collection-definition.js";
import { scheduleCollectionToolSlot } from "#shared/schedule-collection-tools.js";
import {
  assertScheduleCollectionNameAvailable,
  createWebSearchToolDefinition,
  ResolveAgentError,
  resolveAgentConfig,
  resolveChannelValue,
  resolveConnectionValue,
  resolveDynamicSourceFromValue,
  resolveHookValue,
  resolveInstructionsValue,
  resolveMemoryValue,
  resolveRemoteAgentValue,
  resolveSandboxNamespace,
  resolveScheduleCollectionValues,
  resolveScheduleValue,
  resolveSkillValue,
  resolveToolValue,
  sourceRefOf,
  toRuntimeNodeId,
  type StaticAgentConfigFacts,
  type StaticNodeResource,
} from "#compiler/resolve/values.js";
import { type ModuleSourceRef } from "#shared/source-ref.js";

export interface StaticNodeDescriptor {
  readonly agentId?: string;
  readonly agentRoot: string;
  readonly appRoot: string;
  readonly config?: StaticAgentConfigFacts;
  readonly diagnosticsSummary: DiscoverDiagnosticsSummary;
  readonly disabledTools?: readonly string[];
  readonly effectiveChannelRoutes?: readonly ChannelRouteDescriptor[];
  readonly nodeId: string;
  readonly resources: readonly StaticNodeResource[];
  readonly subagentNames?: readonly string[];
  readonly workspaceResourceRoot: WorkspaceResourceRoot;
}

export interface BundledNodeDescriptor {
  readonly config?: StaticAgentConfigFacts;
  readonly modules: Readonly<Record<string, ProgrammaticModuleNamespace>>;
  readonly resources: readonly StaticNodeResource[];
}

const DESCRIPTORS_KEY = Symbol.for("eve.bundled-node-descriptors");
type DescriptorMap = WeakMap<ResolvedRuntimeAgentNode, Omit<BundledNodeDescriptor, "modules">>;
const descriptors = (): DescriptorMap =>
  ((globalThis as Record<symbol, DescriptorMap | undefined>)[DESCRIPTORS_KEY] ??= new WeakMap());

export const setBundledNodeDescriptor = (
  node: ResolvedRuntimeAgentNode,
  descriptor: Omit<BundledNodeDescriptor, "modules">,
): void => void descriptors().set(node, descriptor);

export const bundledNodeDescriptorOf = (
  node: ResolvedRuntimeAgentNode,
): Omit<BundledNodeDescriptor, "modules"> | undefined => descriptors().get(node);

export const collectToolFileSlots = (
  tools: readonly ResolvedToolDefinition[],
  definitions: readonly ResolvedDefinition[],
  disabled: readonly string[],
): Set<string> =>
  new Set([
    ...tools.flatMap((t) => (t.owner.kind === "framework" ? [] : [t.name])),
    ...definitions.flatMap((d) =>
      d.kind === "tool" && d.extensionNamespace === undefined ? [d.slug] : [],
    ),
    ...disabled,
  ]);
function hostScheduleCollection(
  host: ResolvedScheduleCollection,
  collection: ResolvedScheduleCollection & { readonly kind: "schedules" },
  toolFiles: ReadonlySet<string>,
): ResolvedScheduleCollection & { readonly kind: "schedules" } {
  const offersTools =
    host.definition.tool !== false &&
    !toolFiles.has(
      scheduleCollectionToolSlot({ name: collection.name, namedScope: host.namedScope }),
    );
  return {
    application: host.application,
    definition: host.definition,
    kind: "schedules",
    logicalPath: collection.logicalPath,
    name: collection.name,
    ...(host.namedScope !== undefined && { namedScope: host.namedScope }),
    ...(offersTools && { offersTools: true as const }),
    sourceId: collection.sourceId,
    sourceKind: collection.sourceKind,
    ...(collection.exportName !== undefined && { exportName: collection.exportName }),
  };
}

export interface ResolveNodeFromModulesOptions {
  readonly getDisabledTools?: () => readonly string[];
  readonly hostScheduleCollections?: ReadonlyMap<string, ResolvedScheduleCollection>;
  readonly hasConfigModule?: boolean;
  readonly loadExport: (source: ModuleSourceRef, kind: string) => Promise<unknown>;
  readonly loadNamespace: (
    source: ModuleSourceRef,
    kind: string,
  ) => Promise<ProgrammaticModuleNamespace>;
  readonly onDisabledChannel?: (sourceId: string) => void;
  readonly onDisabledTool?: (
    sourceId: string,
    toolName: string,
    pendingCollections: readonly ResolvedScheduleCollection[],
  ) => void;
  readonly onRequireRuntimeEntry?: (sourceId: string) => void;
  readonly planChannelRoutes?: (descriptors: readonly ChannelRouteDescriptor[]) => ChannelRoutePlan;
  readonly resolveSandboxRevisionHash?: (source: ModuleSourceRef) => Promise<string>;
  readonly resolvedConfig?: ResolvedAgentDefinition;
  readonly wrapErrors?: boolean;
}

export async function resolveNodeFromModules(
  descriptor: StaticNodeDescriptor,
  options: ResolveNodeFromModulesOptions,
): Promise<{
  readonly agent: ResolvedAgent;
  readonly bundledResources: readonly StaticNodeResource[];
  readonly channelRoutes?: ChannelRoutePlan;
}> {
  const tools: ResolvedToolDefinition[] = [];
  const definitions: ResolvedDefinition[] = [];
  const pendingMemories: { readonly source: ModuleSourceRef; readonly value: unknown }[] = [];
  const pendingCollections: (ResolvedScheduleCollection & { readonly kind: "schedules" })[] = [];
  const pendingCollectionRaw: { readonly source: ModuleSourceRef; readonly value: unknown }[] = [];
  const skills: ResolvedSkillDefinition[] = [];
  const instructions: ResolvedInstructionsDefinition[] = [];
  const connections: ResolvedConnectionDefinition[] = [];
  const schedules: ResolvedScheduleDefinition[] = [];
  const channelDescriptors: ChannelRouteDescriptor[] = [];
  const channelOwners = new Map<string, AgentSourceOwner>();
  const resolvedChannelsByKey = new Map<string, ResolvedChannelDefinition>();
  const subscribingChannelNames = new Set<string>();
  const bundledResources: StaticNodeResource[] = [];
  let sandbox: ResolvedSandboxDefinition | undefined;
  const appName = descriptor.config?.name ?? descriptor.agentId ?? "agent";

  const orderedResources = [
    ...descriptor.resources.filter((r) => r.kind === "schedule"),
    ...descriptor.resources.filter((r) => r.kind !== "schedule"),
  ];

  for (const entry of orderedResources) {
    const keepModule = () =>
      bundledResources.push({
        kind: entry.kind,
        owner: entry.owner,
        source: sourceRefOf(entry.source),
      } as StaticNodeResource);
    const keepStatic = (staticValue: unknown) =>
      bundledResources.push({
        kind: entry.kind,
        owner: entry.owner,
        source: { logicalPath: entry.source.logicalPath, sourceId: entry.source.sourceId },
        staticValue,
      } as StaticNodeResource);
    try {
      switch (entry.kind) {
        case "channel": {
          const res = resolveChannelValue(
            entry.source,
            await options.loadExport(entry.source, "channel"),
          );
          if (res.kind === "disabled") {
            options.onDisabledChannel?.(entry.source.sourceId);
          } else {
            channelOwners.set(entry.source.sourceId, entry.owner);
            channelDescriptors.push(...res.descriptors);
            for (const [k, v] of res.resolved) resolvedChannelsByKey.set(k, v);
            if (res.offersSubscriptions) subscribingChannelNames.add(res.name);
          }
          break;
        }
        case "connection": {
          const res = resolveConnectionValue(
            entry.source,
            await options.loadExport(entry.source, "connection"),
            entry.owner,
          );
          if (res.kind === "connection") {
            if (
              res.definition.experimental_events !== undefined &&
              descriptor.nodeId !== ROOT_COMPILED_AGENT_NODE_ID
            ) {
              throw new Error("experimental_events currently requires a root-agent connection.");
            }
            connections.push(res.definition);
          } else {
            definitions.push(res.definition);
          }
          bundledResources.push({
            kind: "connection",
            owner: entry.owner,
            source: { ...sourceRefOf(entry.source), connectionName: entry.source.connectionName },
          });
          options.onRequireRuntimeEntry?.(entry.source.sourceId);
          break;
        }
        case "hook": {
          definitions.push(
            resolveHookValue(entry.source, await options.loadExport(entry.source, "hook")),
          );
          keepModule();
          options.onRequireRuntimeEntry?.(entry.source.sourceId);
          break;
        }
        case "instructions": {
          if (entry.staticValue !== undefined) {
            instructions.push(entry.staticValue);
            bundledResources.push(entry);
            break;
          }
          const val =
            entry.source.sourceKind === "markdown"
              ? entry.source.definition
              : await options.loadExport(entry.source, "instructions");
          const res = resolveInstructionsValue(entry.source, val, entry.owner);
          if (res.kind === "instructions") {
            instructions.push(res.definition);
            keepStatic(res.definition);
          } else {
            definitions.push(res.definition);
            keepModule();
            options.onRequireRuntimeEntry?.(entry.source.sourceId);
          }
          break;
        }
        case "memory": {
          const val = await options.loadExport(entry.source, "memory");
          resolveMemoryValue(entry.source, val, new Set());
          pendingMemories.push({ source: entry.source, value: val });
          keepModule();
          options.onRequireRuntimeEntry?.(entry.source.sourceId);
          break;
        }
        case "sandbox": {
          const revisionHash =
            entry.revisionHash ?? (await options.resolveSandboxRevisionHash!(entry.source));
          const ns = entry.inheritsParent
            ? undefined
            : await options.loadNamespace(entry.source, "sandbox");
          sandbox = resolveSandboxNamespace(entry.source, ns, revisionHash, entry.inheritsParent);
          bundledResources.push({
            ...(sandbox.kind === "parent" && { inheritsParent: true }),
            kind: "sandbox",
            owner: entry.owner,
            revisionHash: sandbox.revisionHash,
            source: sourceRefOf(entry.source),
          });
          if (sandbox.kind !== "parent") options.onRequireRuntimeEntry?.(entry.source.sourceId);
          break;
        }
        case "schedule": {
          if (entry.staticValue !== undefined) {
            schedules.push(entry.staticValue);
            bundledResources.push(entry);
            break;
          }
          const val =
            entry.source.sourceKind === "module"
              ? await options.loadExport(entry.source, "schedule")
              : entry.source.definition;
          if (isScheduleCollectionDefinition(val)) {
            if (entry.source.sourceKind !== "module") {
              throw new Error(
                `Schedule collections must be authored as modules: "${entry.source.logicalPath}".`,
              );
            }
            const cols = resolveScheduleCollectionValues(entry.source, val, appName, new Set());
            for (const col of cols) {
              assertScheduleCollectionNameAvailable(pendingCollections, col);
              pendingCollections.push(col);
            }
            pendingCollectionRaw.push({ source: entry.source, value: val });
            keepModule();
            options.onRequireRuntimeEntry?.(entry.source.sourceId);
            break;
          }
          const schedule = resolveScheduleValue(entry.source, val, entry.owner);
          schedules.push(schedule);
          if (schedule.sourceKind === "module" && schedule.hasRun) {
            keepModule();
            options.onRequireRuntimeEntry?.(entry.source.sourceId);
          } else {
            const { run: _run, ...rest } = schedule;
            keepStatic(rest);
          }
          break;
        }
        case "skill": {
          if (entry.staticValue !== undefined) {
            skills.push(entry.staticValue);
            bundledResources.push(entry);
            break;
          }
          const val =
            entry.source.sourceKind === "skill-package"
              ? undefined
              : entry.source.sourceKind === "markdown"
                ? entry.source.definition
                : await options.loadExport(entry.source, "skill");
          const res = resolveSkillValue(entry.source, val, entry.owner);
          if (res.kind === "skill") {
            skills.push(res.definition);
            keepStatic(res.definition);
          } else {
            definitions.push(res.definition);
            keepModule();
            options.onRequireRuntimeEntry?.(entry.source.sourceId);
          }
          break;
        }
        case "tool": {
          if (entry.staticWebSearch !== undefined) {
            tools.push(
              createWebSearchToolDefinition(entry.source, entry.staticWebSearch, entry.owner),
            );
            bundledResources.push(entry);
            break;
          }
          const res = resolveToolValue(
            entry.source,
            await options.loadExport(entry.source, "tool"),
            entry.owner,
          );
          if (res.kind === "disabled") {
            options.onDisabledTool?.(entry.source.sourceId, res.name, pendingCollections);
          } else if (res.kind === "dynamic") {
            definitions.push(res.definition);
            keepModule();
            options.onRequireRuntimeEntry?.(entry.source.sourceId);
          } else {
            if (res.kind === "web-search-tool" && entry.owner.kind === "extension") {
              throw new Error("Web search cannot be configured by an extension source.");
            }
            tools.push(res.definition);
            if (res.definition.behavior?.handling?.kind === "provider-tool") {
              const { kind: _kind, ...selection } = res.definition.behavior.handling;
              bundledResources.push({
                kind: "tool",
                owner: entry.owner,
                source: sourceRefOf(entry.source),
                staticWebSearch: selection,
              });
            } else {
              keepModule();
            }
            if (res.hasExecute || res.definition.behavior?.handling?.kind === "dispatch") {
              options.onRequireRuntimeEntry?.(entry.source.sourceId);
            }
          }
          break;
        }
      }
    } catch (error) {
      if (!options.wrapErrors || error instanceof ResolveAgentError) throw error;
      throw new ResolveAgentError(
        `Failed to resolve ${entry.kind} from "${entry.source.logicalPath}": ${toErrorMessage(error)}`,
        { logicalPath: entry.source.logicalPath, sourceId: entry.source.sourceId },
      );
    }
  }

  if (sandbox === undefined) {
    throw new Error(`Agent node "${descriptor.nodeId}" has no selected sandbox source.`);
  }
  for (const col of pendingCollections) {
    const conflict = schedules.find((s) => s.name === col.name);
    if (conflict !== undefined) {
      throw new Error(
        `Schedule collection "${col.logicalPath}" and schedule "${conflict.logicalPath}" both resolve to the name "${col.name}". Set a different "id" on the collection, or rename one of the files.`,
      );
    }
  }
  if (descriptor.subagentNames !== undefined) {
    assertStaticConnectionOwnership({
      connectionNames: connections.map((c) => c.connectionName),
      subagentNames: descriptor.subagentNames,
      toolNames: tools.map((t) => t.name),
    });
  }
  assertSubscriptionSourceNamesDistinct({
    channelNames: subscribingChannelNames,
    connectionNames: connections
      .filter((c) => c.experimental_events !== undefined)
      .map((c) => c.connectionName),
  });

  const disabledTools = options.getDisabledTools?.() ?? descriptor.disabledTools ?? [];
  const toolFiles = collectToolFileSlots(tools, definitions, disabledTools);
  for (const mem of pendingMemories)
    definitions.push(resolveMemoryValue(mem.source, mem.value, toolFiles));
  for (const raw of pendingCollectionRaw) {
    const collections = resolveScheduleCollectionValues(raw.source, raw.value, appName, toolFiles);
    const hostCollections = options.hostScheduleCollections;
    definitions.push(
      ...(hostCollections === undefined
        ? collections
        : collections.flatMap((collection) => {
            const host = hostCollections.get(collection.name);
            return host === undefined ? [] : [hostScheduleCollection(host, collection, toolFiles)];
          })),
    );
  }
  assertUniqueResourceNames(
    skills.map((skill) => skill.name),
    "skill",
  );
  assertUniqueResourceNames(
    instructions.map((instruction) => instruction.name),
    "instructions",
  );
  assertUniqueResourceNames(
    connections.map((connection) => connection.connectionName),
    "connection",
  );
  assertUniqueResourceNames(
    schedules.map((schedule) => schedule.name),
    "schedule",
  );
  assertUniqueResourceNames(
    definitions.map(
      (definition) =>
        `${definition.kind} ${
          "slug" in definition
            ? definition.slug
            : "slot" in definition
              ? definition.slot
              : definition.name
        }`,
    ),
    "definition",
  );

  const channelRoutes = options.planChannelRoutes?.(channelDescriptors);
  const effectiveRoutes = channelRoutes?.effective ?? descriptor.effectiveChannelRoutes ?? [];
  if (channelRoutes !== undefined) {
    for (const ch of channelRoutes.effective) options.onRequireRuntimeEntry?.(ch.sourceId);
  }
  const seenChannelIds = new Set<string>();
  for (const ch of effectiveRoutes) {
    if (seenChannelIds.has(ch.sourceId)) continue;
    seenChannelIds.add(ch.sourceId);
    bundledResources.push({
      kind: "channel",
      owner: channelOwners.get(ch.sourceId) ?? { kind: "application" },
      source: sourceRefOf(ch),
    });
  }
  const channels = effectiveRoutes.map((d) => {
    const resolved = resolvedChannelsByKey.get(`${d.sourceId}\0${d.method}\0${d.urlPath}`);
    if (resolved === undefined) {
      throw new ResolveAgentError(
        `Missing resolved channel route ${d.method} ${d.urlPath} from "${d.logicalPath}".`,
        { logicalPath: d.logicalPath, nodeId: descriptor.nodeId, sourceId: d.sourceId },
      );
    }
    return resolved;
  });

  let config = options.resolvedConfig;
  if (config === undefined && descriptor.config !== undefined) {
    const authored = options.hasConfigModule
      ? await options.loadExport(descriptor.config.source, "agent config")
      : undefined;
    config = resolveAgentConfig(descriptor.config, authored);
  }

  const agent: ResolvedAgent = {
    channels,
    ...(config !== undefined && { config }),
    connections,
    definitions,
    instructions,
    metadata: {
      agentRoot: descriptor.agentRoot,
      appRoot: descriptor.appRoot,
      diagnosticsSummary: { ...descriptor.diagnosticsSummary },
    },
    sandbox,
    ...(schedules.length > 0 && { schedules }),
    skills,
    tools,
    workspaceResourceRoot: descriptor.workspaceResourceRoot,
    workspaceSpec: { rootEntries: [...descriptor.workspaceResourceRoot.rootEntries] },
  };
  return { agent, bundledResources, ...(channelRoutes !== undefined && { channelRoutes }) };
}

function getModuleNamespace(
  modules: Readonly<Record<string, ProgrammaticModuleNamespace>>,
  nodeId: string,
  ref: ModuleSourceRef,
  label: string,
): ProgrammaticModuleNamespace {
  const ns = modules[ref.sourceId];
  const missing = `Missing compiled module namespace for ${label} source "${ref.sourceId}" in node "${nodeId}".`;
  if (ns === undefined)
    throw new ResolveAgentError(missing, { logicalPath: ref.logicalPath, sourceId: ref.sourceId });
  return expectObjectRecord(ns, missing);
}

async function loadFromModules(
  modules: Readonly<Record<string, ProgrammaticModuleNamespace>>,
  nodeId: string,
  ref: ModuleSourceRef,
  label: string,
): Promise<unknown> {
  return await materializeAuthoredModuleExport(
    getAuthoredModuleExport(getModuleNamespace(modules, nodeId, ref, label), ref),
  );
}

export function createBundledAgentEntry(input: {
  readonly hostMetadata: HostBuildMetadata;
  readonly nodes: Readonly<Record<string, BundledNodeDescriptor>>;
}): BundledAgentEntry {
  const buildGraph = async (graphInput?: BuildGraphInput): Promise<ResolvedAgentGraphBundle> => {
    const nodesByNodeId = new Map<string, ResolvedAgentGraphBundle["root"]>();
    const subagentByNodeId = new Map(input.hostMetadata.subagents.map((s) => [s.nodeId, s]));
    const childrenByParent = new Map<string, HostBuildMetadata["subagents"][number][]>();
    const parentByChild = new Map<string, string>();
    for (const s of input.hostMetadata.subagents) {
      parentByChild.set(s.nodeId, s.parentNodeId);
      const list = childrenByParent.get(s.parentNodeId);
      if (list === undefined) childrenByParent.set(s.parentNodeId, [s]);
      else list.push(s);
    }

    const resolveNode = async (nodeId: string): Promise<ResolvedAgentGraphBundle["root"]> => {
      const desc = input.nodes[nodeId];
      const nodeMeta = input.hostMetadata.nodes[nodeId];
      if (desc === undefined || nodeMeta === undefined)
        throw new ResolveAgentError(`Missing bundled agent node "${nodeId}".`, { nodeId });
      const runtimeNodeId = toRuntimeNodeId(nodeId);
      const disabledTools = disabledToolNames(nodeMeta.sourceComposition);
      const sub = subagentByNodeId.get(nodeId);
      const childSubagents = childrenByParent.get(nodeId) ?? [];
      const { agent } = await resolveNodeFromModules(
        {
          agentId: sub?.name,
          agentRoot: nodeMeta.agentRoot,
          appRoot: nodeMeta.appRoot,
          config: desc.config,
          diagnosticsSummary: input.hostMetadata.diagnosticsSummary,
          disabledTools,
          effectiveChannelRoutes: nodeMeta.channelRoutes.effective,
          nodeId,
          resources: desc.resources,
          subagentNames: [
            ...childSubagents.map((s) => s.name),
            ...nodeMeta.remoteAgents.map((r) => r.name),
          ],
          workspaceResourceRoot: nodeMeta.workspaceResourceRoot,
        },
        {
          hasConfigModule:
            desc.config !== undefined && desc.modules[desc.config.source.sourceId] !== undefined,
          loadExport: (source, kind) => loadFromModules(desc.modules, nodeId, source, kind),
          loadNamespace: async (source, kind) =>
            getModuleNamespace(desc.modules, nodeId, source, kind),
          hostScheduleCollections: graphInput?.hostScheduleCollections,
          wrapErrors: true,
        },
      );

      const subagents: ResolvedRuntimeDelegationNode[] = [];
      for (const child of childSubagents) {
        const childDesc = input.nodes[child.nodeId];
        if (childDesc === undefined)
          throw new ResolveAgentError(`Missing bundled subagent node "${child.nodeId}".`, {
            nodeId: runtimeNodeId,
            sourceId: child.nodeId,
          });
        const childNode = await resolveNode(child.nodeId);
        const variant =
          child.configResolver === undefined
            ? {
                description: child.description!,
                ...(childNode.agent.config?.tool !== undefined && {
                  tool: childNode.agent.config.tool,
                }),
              }
            : {
                dynamic: {
                  ...child.configResolver,
                  ...resolveDynamicSourceFromValue(
                    child.configResolver,
                    await loadFromModules(
                      childDesc.modules,
                      child.nodeId,
                      child.configResolver,
                      "dynamic subagent",
                    ),
                    "dynamic subagent",
                  ),
                },
              };
        subagents.push({
          ...variant,
          kind: "subagent",
          ...sourceRefOf(child),
          name: child.name,
          nodeId: toRuntimeNodeId(child.nodeId),
        } satisfies ResolvedRuntimeSubagentNode);
      }
      for (const remote of nodeMeta.remoteAgents) {
        subagents.push(
          await resolveRemoteAgentValue(
            remote,
            await loadFromModules(desc.modules, nodeId, remote, "remote agent"),
          ),
        );
      }

      const assembled = await assembleRuntimeAgentNode({
        agent,
        agentId: sub?.name,
        disabledToolNames: disabledTools,
        nodeId: runtimeNodeId,
        sourceId: sub?.sourceId,
        subagents,
      });
      setBundledNodeDescriptor(assembled, {
        ...(desc.config !== undefined && { config: desc.config }),
        resources: desc.resources,
      });
      nodesByNodeId.set(runtimeNodeId, assembled);
      return assembled;
    };

    const root = await resolveNode(ROOT_COMPILED_AGENT_NODE_ID);
    attachInheritedSandboxWorkspaceResources({
      nodesByNodeId,
      parentNodeIdByChildNodeId: parentByChild,
      toNodeId: toRuntimeNodeId,
      wrapError: (message, nodeId) => new ResolveAgentError(message, { nodeId }),
    });
    return { nodesByNodeId, root };
  };

  return {
    agentName: input.hostMetadata.agentName,
    buildGraph,
    extensionMounts: input.hostMetadata.extensionMounts,
    hostMetadata: input.hostMetadata,
  };
}

function assertUniqueResourceNames(names: readonly string[], label: string): void {
  const seen = new Set<string>();
  for (const name of names) {
    if (seen.has(name)) {
      throw new Error(`Duplicate ${label} name "${name}" in agent node.`);
    }
    seen.add(name);
  }
}
