import type { ProgrammaticModuleNamespace } from "#compiler/source-graph.js";
import { getBoundSandboxEnvironment, isSandboxEnvironment } from "#context/sandbox-environment.js";
import type { StaticAgentEntry } from "#execution/session/runtime-artifacts-source.js";
import type { RuntimeAgentDefinition } from "#hosts/runtime/blueprint.js";
import { ROOT_COMPILED_AGENT_NODE_ID } from "#shared/agent-node-id.js";
import { IncompatibleBundleFormatError } from "#shared/bundle-format.js";
import type { HostBuildMetadata } from "#shared/host-metadata.js";
import type { NamedSkillDefinition } from "#shared/skill-definition.js";

const EVE_STATIC_BYTES_KEY = "__eveBase64Bytes";

export function encodeStaticSkillPackage(pkg: NamedSkillDefinition): unknown {
  if (pkg.files === undefined) return pkg;
  return {
    ...pkg,
    files: Object.fromEntries(
      Object.entries(pkg.files).map(([relPath, content]) => [
        relPath,
        content instanceof Uint8Array
          ? { [EVE_STATIC_BYTES_KEY]: Buffer.from(content).toString("base64") }
          : content,
      ]),
    ),
  };
}

function reviveStaticResource(value: unknown): unknown {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return value;
  const record = value as Record<string, unknown>;
  const rawFiles = record.files;
  if (typeof rawFiles !== "object" || rawFiles === null || Array.isArray(rawFiles)) return value;
  let changed = false;
  const revivedFiles: Record<string, unknown> = {};
  for (const [relPath, entry] of Object.entries(rawFiles as Record<string, unknown>)) {
    if (
      typeof entry === "object" &&
      entry !== null &&
      !Array.isArray(entry) &&
      typeof (entry as Record<string, unknown>)[EVE_STATIC_BYTES_KEY] === "string"
    ) {
      revivedFiles[relPath] = new Uint8Array(
        Buffer.from((entry as Record<string, string>)[EVE_STATIC_BYTES_KEY]!, "base64"),
      );
      changed = true;
    } else {
      revivedFiles[relPath] = entry;
    }
  }
  return changed ? { ...record, files: revivedFiles } : value;
}

export type SlotEntryRef = { readonly kind: "module" | "static"; readonly sourceId: string };

export interface StaticNodeSlotMap {
  readonly channels: Readonly<Record<string, string>>;
  readonly configSourceId?: string;
  readonly connections: Readonly<Record<string, string>>;
  readonly disabledTools?: readonly string[];
  readonly hooks: Readonly<Record<string, string>>;
  readonly instructions: readonly (SlotEntryRef & { readonly slot?: string })[];
  readonly memory: Readonly<Record<string, string>>;
  readonly name: string;
  readonly sandboxSourceId?: string;
  readonly schedules: Readonly<Record<string, SlotEntryRef>>;
  readonly skills: Readonly<Record<string, SlotEntryRef>>;
  readonly subagents: Readonly<
    Record<
      string,
      | { readonly kind: "node"; readonly nodeId: string }
      | { readonly kind: "module"; readonly sourceId: string }
    >
  >;
  readonly tools: Readonly<Record<string, string>>;
  readonly workspaceRootEntries?: readonly string[];
  readonly workspaceSourcePaths?: readonly string[];
}

export interface StaticAgentEntryData {
  readonly hostMetadata: HostBuildMetadata;
  readonly nodeSlots: Readonly<Record<string, StaticNodeSlotMap>>;
  readonly staticResources: Readonly<Record<string, unknown>>;
}

export const staticResourceKey = (nodeId: string | undefined, sourceId: string): string =>
  nodeId === undefined || nodeId === ROOT_COMPILED_AGENT_NODE_ID
    ? sourceId
    : `${nodeId}::${sourceId}`;

export function extractSandboxProviderName(sandbox: unknown): string | undefined {
  if (isSandboxEnvironment(sandbox)) return sandbox.provider;
  if (typeof sandbox === "function") return getBoundSandboxEnvironment(sandbox)?.provider;
  const env =
    typeof sandbox === "object" && sandbox !== null
      ? (sandbox as { readonly environment?: unknown }).environment
      : undefined;
  return isSandboxEnvironment(env) ? env.provider : undefined;
}

export async function resolveEntryChannelModules(
  modulesByNode: Readonly<Record<string, Readonly<Record<string, ProgrammaticModuleNamespace>>>>,
  channelRefs: readonly (readonly [string, string])[],
): Promise<Readonly<Record<string, Readonly<Record<string, ProgrammaticModuleNamespace>>>>> {
  if (channelRefs.length === 0) return modulesByNode;
  const next = Object.fromEntries(Object.entries(modulesByNode).map(([k, v]) => [k, { ...v }]));
  for (const [nodeId, sourceId] of channelRefs) {
    const ns = next[nodeId]?.[sourceId];
    if (ns !== undefined && typeof ns.default === "function") {
      next[nodeId]![sourceId] = { ...ns, default: await (ns.default as () => Promise<unknown>)() };
    }
  }
  return next;
}

export function assembleNodeConfig(
  slots: StaticNodeSlotMap,
  modules: ReadonlyMap<string, ProgrammaticModuleNamespace>,
  staticResources: Readonly<Record<string, unknown>>,
  childConfigs: ReadonlyMap<string, RuntimeAgentDefinition>,
  nodeId?: string,
  parentModel?: RuntimeAgentDefinition["model"],
): RuntimeAgentDefinition {
  const mod = (id: string) => modules.get(id)?.default;
  const staticVal = (id: string) => {
    const scoped = staticResourceKey(nodeId, id);
    const raw = scoped in staticResources ? staticResources[scoped] : staticResources[id];
    return reviveStaticResource(raw);
  };
  const valOf = (e: SlotEntryRef) =>
    e.kind === "static" ? staticVal(e.sourceId) : mod(e.sourceId);
  const base = (
    slots.configSourceId
      ? (staticVal(slots.configSourceId) ?? mod(slots.configSourceId))
      : undefined
  ) as Partial<RuntimeAgentDefinition> | undefined;
  const mapObj = <T>(rec: Readonly<Record<string, T>>, fn: (v: T) => unknown) =>
    Object.fromEntries(Object.entries(rec).map(([k, v]) => [k, fn(v)]));
  const merge = (a: Record<string, unknown>, b?: unknown) =>
    Object.keys(a).length > 0 || b !== undefined
      ? { ...a, ...(b as Record<string, unknown> | undefined) }
      : undefined;
  const sNs = slots.sandboxSourceId ? modules.get(slots.sandboxSourceId) : undefined;
  const sandbox =
    sNs === undefined
      ? base?.sandbox
      : sNs.environment !== undefined && typeof sNs.default === "function"
        ? { environment: sNs.environment, select: sNs.default }
        : (sNs.default ?? sNs.environment);
  const instructions =
    slots.instructions.length === 0
      ? undefined
      : slots.instructions.every((e) => e.slot !== undefined)
        ? Object.fromEntries(slots.instructions.map((e) => [e.slot!, valOf(e)]))
        : slots.instructions.map(valOf);
  const rawCompaction = (base as { readonly compaction?: Record<string, unknown> } | undefined)
    ?.compaction;
  const threshold = rawCompaction?.threshold ?? rawCompaction?.thresholdPercent;
  const compaction =
    rawCompaction !== undefined &&
    (rawCompaction.model !== undefined ||
      rawCompaction.modelContextWindowTokens !== undefined ||
      threshold !== undefined)
      ? {
          ...(rawCompaction.model !== undefined && { model: rawCompaction.model }),
          ...(rawCompaction.modelContextWindowTokens !== undefined && {
            modelContextWindowTokens: rawCompaction.modelContextWindowTokens,
          }),
          ...(threshold !== undefined && { threshold }),
        }
      : undefined;
  const model = base?.model ?? parentModel;
  return {
    ...base,
    ...(compaction !== undefined && { compaction }),
    ...(model !== undefined && { model }),
    channels: merge(mapObj(slots.channels, mod), base?.channels),
    connections: merge(mapObj(slots.connections, mod), base?.connections),
    ...(slots.disabledTools?.length && { disabledTools: slots.disabledTools }),
    ...(Object.keys(slots.hooks).length > 0 && { hooks: mapObj(slots.hooks, mod) }),
    id: base?.id ?? slots.name,
    ...(instructions !== undefined && { instructions }),
    ...(Object.keys(slots.memory).length > 0 && { memory: mapObj(slots.memory, mod) }),
    name: base?.name ?? slots.name,
    ...(sandbox !== undefined && { sandbox }),
    schedules: merge(mapObj(slots.schedules, valOf), base?.schedules),
    skills: merge(mapObj(slots.skills, valOf), base?.skills),
    subagents: merge(
      mapObj(slots.subagents, (e) =>
        e.kind === "node" ? childConfigs.get(e.nodeId) : mod(e.sourceId),
      ),
      base?.subagents,
    ),
    tools: merge(mapObj(slots.tools, mod), base?.tools),
    ...((slots.workspaceRootEntries?.length || slots.workspaceSourcePaths?.length) && {
      workspaceSpec: {
        rootEntries: slots.workspaceRootEntries ?? [],
        ...(slots.workspaceSourcePaths?.length && { sourcePaths: slots.workspaceSourcePaths }),
      },
    }),
  } as RuntimeAgentDefinition;
}

export function assembleStaticAgentEntry(
  data: StaticAgentEntryData,
  modulesByNode: Readonly<Record<string, Readonly<Record<string, ProgrammaticModuleNamespace>>>>,
): StaticAgentEntry {
  const assembled = new Map<string, RuntimeAgentDefinition>();
  const visiting = new Set<string>();
  const buildNode = (nodeId: string): RuntimeAgentDefinition => {
    const existing = assembled.get(nodeId);
    if (existing !== undefined) return existing;
    if (visiting.has(nodeId)) throw new Error(`Circular subagent slot reference at "${nodeId}".`);
    const slots = data.nodeSlots[nodeId];
    if (slots === undefined) throw new Error(`Missing static node slots for "${nodeId}".`);
    visiting.add(nodeId);
    for (const sub of Object.values(slots.subagents)) {
      if (sub.kind === "node") buildNode(sub.nodeId);
    }
    visiting.delete(nodeId);
    const cfg = assembleNodeConfig(
      slots,
      new Map(Object.entries(modulesByNode[nodeId] ?? {})),
      data.staticResources,
      assembled,
      nodeId,
    );
    assembled.set(nodeId, cfg);
    return cfg;
  };
  return {
    agentConfig: buildNode(ROOT_COMPILED_AGENT_NODE_ID),
    agentName: data.hostMetadata.agentName,
    hostMetadata: data.hostMetadata,
  };
}

export function createBundledAgentEntry(): never {
  throw new IncompatibleBundleFormatError({ actualVersion: 1 });
}
