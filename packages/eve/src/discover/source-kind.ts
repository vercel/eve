import type { AgentSourceKind, AgentSourceManifest, AgentSourceRefs } from "#discover/manifest.js";

const SOURCE_KIND_BY_SLOT_ROOT: Readonly<Record<string, AgentSourceKind>> = {
  channels: "channel",
  connections: "connection",
  hooks: "hook",
  instructions: "instructions",
  memory: "memory",
  sandbox: "sandbox",
  schedules: "schedule",
  skills: "skill",
  system: "instructions",
  tools: "tool",
};

export function sourceKindOf(logicalPath: string): AgentSourceKind | undefined {
  const root = logicalPath.split("/", 1)[0]!;
  return SOURCE_KIND_BY_SLOT_ROOT[root.includes(".") ? root.slice(0, root.indexOf(".")) : root];
}

export function sourcesOf<K extends AgentSourceKind>(
  manifest: Pick<AgentSourceManifest, "sources">,
  kind: K,
): readonly AgentSourceRefs[K][] {
  return manifest.sources.filter(
    (source): source is AgentSourceRefs[K] => sourceKindOf(source.logicalPath) === kind,
  );
}
