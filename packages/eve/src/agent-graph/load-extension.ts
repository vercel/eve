import { join } from "node:path";
import { pathToFileURL } from "node:url";

import type {
  AgentExtensionEntry,
  AgentExtensionSpec,
  AgentInstructionSpec,
  AgentNodeSpec,
  AgentSkillSpec,
  AgentSubagentSpec,
} from "#agent-graph/spec.js";
import {
  checkExtensionVersionCompatibility,
  EXTENSION_COMPATIBILITY_MANIFEST_FILENAME,
  readExtensionCompatibilityManifest,
} from "#compiler/extension-compatibility.js";
import { isRemoteAgentDefinition } from "#compiler/normalize-subagent.js";
import { discoverAgent } from "#discover/discover-agent.js";
import { stripLogicalPathExtension } from "#discover/filesystem.js";
import { sourcesOf, type AgentSourceManifest } from "#discover/manifest.js";
import { isDynamicSentinel } from "#dynamic/definition.js";
import { resolveInstalledPackageInfo } from "#internal/application/package.js";
import { loadAuthoredModuleNamespace } from "#internal/authored-module-loader.js";
import { defineInstructions } from "#public/definitions/instructions.js";
import { readExtensionSourceRoot } from "#shared/extension-source.js";

const MOUNTED_EXTENSION = Symbol.for("eve.mounted-extension");

const isMountedExtensionMarker = (value: unknown): boolean =>
  (typeof value === "object" || typeof value === "function") &&
  value !== null &&
  Reflect.get(value, MOUNTED_EXTENSION) === true;

const isExtensionHandle = (value: unknown): value is () => unknown =>
  typeof value === "function" && "config" in value && "schema" in value;

async function importExtensionExport(
  agentRoot: string,
  source: { readonly exportName?: string; readonly logicalPath: string },
  appRoot: string,
): Promise<unknown> {
  const filePath = join(agentRoot, source.logicalPath);
  let ns: Record<string, unknown>;
  try {
    ns = (await import(pathToFileURL(filePath).href)) as Record<string, unknown>;
  } catch {
    ns = await loadAuthoredModuleNamespace(filePath, { appRoot });
  }
  return ns[source.exportName ?? "default"] ?? ns.default;
}

function deriveEntryName(logicalPath: string, prefix: string): string {
  const stripped = stripLogicalPathExtension(logicalPath);
  return (stripped.startsWith(prefix) ? stripped.slice(prefix.length) : stripped).replaceAll(
    "/",
    "-",
  );
}

async function loadModuleRecord(
  manifest: AgentSourceManifest,
  kind: "tool" | "hook" | "connection" | "channel",
  prefix: string,
  appRoot: string,
): Promise<Record<string, unknown>> {
  const out: Record<string, unknown> = {};
  for (const source of sourcesOf(manifest, kind)) {
    out[deriveEntryName(source.logicalPath, prefix)] = await importExtensionExport(
      manifest.agentRoot,
      source,
      appRoot,
    );
  }
  return out;
}

async function loadManifestToExtensionSpec(
  manifest: AgentSourceManifest,
  appRoot: string,
): Promise<AgentExtensionSpec> {
  const instructions: AgentInstructionSpec[] = [];
  for (const source of sourcesOf(manifest, "instructions")) {
    instructions.push(
      source.sourceKind === "markdown"
        ? defineInstructions(source.definition)
        : ((await importExtensionExport(
            manifest.agentRoot,
            source,
            appRoot,
          )) as AgentInstructionSpec),
    );
  }

  const [tools, hooks, connections, channels] = await Promise.all([
    loadModuleRecord(manifest, "tool", "tools/", appRoot),
    loadModuleRecord(manifest, "hook", "hooks/", appRoot),
    loadModuleRecord(manifest, "connection", "connections/", appRoot),
    loadModuleRecord(manifest, "channel", "channels/", appRoot),
  ]);

  const skills: Record<string, AgentSkillSpec> = {};
  for (const source of sourcesOf(manifest, "skill")) {
    if (source.sourceKind === "markdown") {
      skills[deriveEntryName(source.logicalPath, "skills/")] = {
        content: source.definition.content,
        description: source.definition.description,
        ...(source.definition.metadata !== undefined && { metadata: source.definition.metadata }),
      };
    } else if (source.sourceKind === "skill-package") {
      skills[source.name] = {
        content: source.content,
        description: source.description,
        ...(source.metadata !== undefined && { metadata: source.metadata }),
      };
    } else {
      skills[deriveEntryName(source.logicalPath, "skills/")] = (await importExtensionExport(
        manifest.agentRoot,
        source,
        appRoot,
      )) as AgentSkillSpec;
    }
  }

  const schedules: Record<string, unknown> = {};
  for (const source of sourcesOf(manifest, "schedule")) {
    schedules[deriveEntryName(source.logicalPath, "schedules/")] =
      source.sourceKind === "markdown"
        ? source.definition
        : await importExtensionExport(manifest.agentRoot, source, appRoot);
  }

  const subagents: Record<string, AgentSubagentSpec> = {};
  for (const subagent of manifest.subagents) {
    const childManifest = subagent.manifest;
    const configValue =
      childManifest.configModule === undefined
        ? undefined
        : await importExtensionExport(childManifest.agentRoot, childManifest.configModule, appRoot);
    if (isRemoteAgentDefinition(configValue)) {
      subagents[subagent.subagentId] = { definition: configValue, kind: "remote" };
    } else if (isDynamicSentinel(configValue)) {
      subagents[subagent.subagentId] = { kind: "dynamic", resolver: configValue as never };
    } else {
      const childExt = await loadManifestToExtensionSpec(childManifest, appRoot);
      const raw = (configValue ?? {}) as Partial<AgentNodeSpec>;
      subagents[subagent.subagentId] = {
        kind: "local",
        spec: { ...raw, ...childExt, model: raw.model ?? "anthropic/claude-sonnet-4-6" },
      };
    }
  }

  return {
    ...(instructions.length > 0 && { instructions }),
    ...(Object.keys(tools).length > 0 && { tools }),
    ...(Object.keys(skills).length > 0 && { skills }),
    ...(Object.keys(hooks).length > 0 && { hooks }),
    ...(Object.keys(connections).length > 0 && { connections }),
    ...(Object.keys(channels).length > 0 && { channels }),
    ...(Object.keys(schedules).length > 0 && { schedules }),
    ...(Object.keys(subagents).length > 0 && { subagents }),
  };
}

export async function loadExtensionContribution(
  namespace: string,
  entry: AgentExtensionEntry,
  appRoot: string,
): Promise<AgentExtensionSpec> {
  const target: unknown = isExtensionHandle(entry) ? entry() : entry;
  const sourceRoot = readExtensionSourceRoot(target);
  if (sourceRoot !== undefined) {
    let compatManifest;
    try {
      compatManifest = await readExtensionCompatibilityManifest(
        join(sourceRoot, EXTENSION_COMPATIBILITY_MANIFEST_FILENAME),
      );
    } catch (error) {
      if ((error as NodeJS.ErrnoException | null)?.code !== "ENOENT") throw error;
    }
    if (compatManifest !== undefined) {
      const consumerVersion = resolveInstalledPackageInfo().version;
      const incompatibility = checkExtensionVersionCompatibility(compatManifest, consumerVersion);
      if (incompatibility !== undefined) {
        throw new Error(
          incompatibility.kind === "newer-eve"
            ? `Extension "${namespace}" requires eve >= ${incompatibility.minimumVersion} (current: ${consumerVersion}).`
            : `Extension "${namespace}" uses unsupported distribution contract major ${incompatibility.contractMajor}.`,
        );
      }
    }
    const discovered = await discoverAgent({
      agentRoot: sourceRoot,
      appRoot: sourceRoot,
      role: "extension",
    });
    return await loadManifestToExtensionSpec(discovered.manifest, appRoot);
  }
  if (isMountedExtensionMarker(target)) {
    throw new Error(
      `Extension "${namespace}" was mounted without a discoverable extension directory. ` +
        "Import the extension from an extension package (its entry file must be named extension.js or extension.ts), or pass an inline extension object.",
    );
  }
  return entry as AgentExtensionSpec;
}
