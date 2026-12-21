import { readdir, readFile } from "node:fs/promises";
import { basename, dirname, extname, join, posix as pathPosix, resolve } from "node:path";

import {
  isPrebuiltDevelopmentExtensionSourcePath,
  loadPrebuiltDevelopmentExtensionModule,
  prepareDevelopmentExtensions,
  type DevelopmentExtensionSelection,
} from "#compiler/development-extensions.js";
import type { CompilerDiagnostic } from "#compiler/diagnostics.js";
import { listApplicationModulePaths } from "#compiler/project-sources.js";
import { canonicalSourceSlot } from "#compiler/source-graph.js";
import { discoverAgent } from "#discover/discover-agent.js";
import { mountRefNamespace } from "#discover/extensions.js";
import {
  sourcesOf,
  type AgentSourceManifest,
  type ResolvedExtensionMount,
} from "#discover/manifest.js";
import { isDynamicSentinel } from "#dynamic/definition.js";
import {
  createAuthoredModuleGraph,
  type AuthoredModuleGraph,
} from "#internal/authored-module-graph.js";
import {
  loadAuthoredModuleNamespace,
  type AuthoredModuleLoadOptions,
  type ExtensionMountEntry,
} from "#internal/authored-module-loader.js";
import { runWithInProcessCompile } from "#internal/in-process-compile-scope.js";
import { ROOT_COMPILED_AGENT_NODE_ID } from "#shared/agent-node-id.js";
import { definedFields } from "#shared/objects.js";
import { isRemoteAgentDefinition } from "#shared/remote-agent.js";
import type { NamedSkillDefinition, SkillPackageDefinition } from "#shared/skill-definition.js";

import type {
  InlineConnectionEntry,
  InlineExtensionSpec,
  InlineInstructionsEntry,
  InlineSandboxDefinition,
  InlineScheduleEntry,
  InlineSubagentEntry,
  InlineToolEntry,
  RuntimeAgentDefinition,
} from "#hosts/runtime/blueprint.js";
import type { RuntimeChannelInput } from "#hosts/runtime/types.js";

export interface LoadDirectoryAgentOptions {
  readonly appRoot?: string;
  readonly cacheBust?: string;
  readonly developmentExtensions?: DevelopmentExtensionSelection;
}

export interface LoadedDirectoryAgentConfig {
  readonly appRoot: string;
  readonly config: RuntimeAgentDefinition;
  readonly id: string;
  readonly name: string;
}

function slugOf(logicalPath: string): string {
  const base = basename(logicalPath);
  const ext = extname(base);
  return ext.length > 0 ? base.slice(0, -ext.length) : base;
}

export async function readSkillPackageFiles(
  rootPath: string,
  relDir = "",
): Promise<Record<string, Uint8Array>> {
  const out: Record<string, Uint8Array> = {};
  const entries = await readdir(relDir === "" ? rootPath : join(rootPath, relDir), {
    withFileTypes: true,
  }).catch(() => []);
  for (const entry of entries) {
    const relPath = relDir === "" ? entry.name : pathPosix.join(relDir, entry.name);
    if (entry.isDirectory()) {
      Object.assign(out, await readSkillPackageFiles(rootPath, relPath));
    } else if (entry.isFile() && relPath.toLowerCase() !== "skill.md") {
      out[relPath] = new Uint8Array(await readFile(join(rootPath, relPath)));
    }
  }
  return out;
}

function toExtensionLoadOptions(
  appRoot: string,
  cacheBust: string | undefined,
  mount?: {
    readonly entry?: ExtensionMountEntry;
    readonly mountId: string;
    readonly sourceRoot: string;
    readonly ancestors?: readonly (ExtensionMountEntry & { readonly mountId: string })[];
  },
  graph?: AuthoredModuleGraph,
): AuthoredModuleLoadOptions {
  return {
    appRoot,
    ...(graph !== undefined && { graph }),
    ...(mount !== undefined && {
      extension: {
        ...(mount.ancestors !== undefined &&
          mount.ancestors.length > 0 && {
            ancestors: mount.ancestors,
          }),
        ...(mount.entry !== undefined && { entry: mount.entry }),
        ...(cacheBust !== undefined && { evaluationId: cacheBust }),
        mountId: mount.mountId,
        sourceRoot: mount.sourceRoot,
      },
    }),
  };
}

async function loadModuleDefault(
  modulePath: string,
  options: AuthoredModuleLoadOptions,
  prebuiltNamespace?: string,
): Promise<unknown> {
  if (
    prebuiltNamespace !== undefined &&
    isPrebuiltDevelopmentExtensionSourcePath(modulePath, prebuiltNamespace)
  ) {
    const ns = await loadPrebuiltDevelopmentExtensionModule(modulePath, prebuiltNamespace);
    return ns.default;
  }
  const ns = await loadAuthoredModuleNamespace(modulePath, options);
  return ns.default;
}

async function loadExtensionSpecFromManifest(
  parentManifest: AgentSourceManifest,
  mount: ResolvedExtensionMount,
  appRoot: string,
  cacheBust: string | undefined,
  parentModel: RuntimeAgentDefinition["model"] | undefined,
  ancestors: readonly (ExtensionMountEntry & { readonly mountId: string })[] = [],
  appGraph?: AuthoredModuleGraph,
): Promise<InlineExtensionSpec> {
  const mountId = `${ancestors.map((a) => a.mountId).join("/")}${ancestors.length > 0 ? "/" : ""}${mount.namespace}`;
  const ref =
    mount.programmaticDeclaration ??
    parentManifest.extensions.find((e) => mountRefNamespace(e.logicalPath) === mount.namespace);
  const mountSourcePath =
    ref !== undefined
      ? join(parentManifest.agentRoot, ref.logicalPath)
      : join(mount.sourceRoot, "extension.ts");
  const entry: ExtensionMountEntry | undefined =
    mount.programmaticDeclaration === undefined
      ? {
          mountSourcePath,
          packageName: mount.packageName,
          sourceRoot: mount.sourceRoot,
          specifier: mount.specifier,
        }
      : mount.programmaticDeclaration.inlineMount === true
        ? {
            config: mount.programmaticDeclaration.config,
            declarationPath: mount.programmaticDeclaration.entryPath,
            mountSourcePath,
            packageName: mount.packageName,
            sourceRoot: mount.sourceRoot,
            specifier: mount.specifier,
          }
        : undefined;
  const loadOpts = toExtensionLoadOptions(appRoot, cacheBust, {
    ancestors,
    entry,
    mountId,
    sourceRoot: mount.sourceRoot,
  });
  const nextAncestors = entry !== undefined ? [...ancestors, { ...entry, mountId }] : ancestors;
  const prebuiltNamespace =
    mount.programmaticDeclaration !== undefined &&
    mount.programmaticDeclaration.inlineMount !== true
      ? mount.namespace
      : undefined;
  const parts = await loadManifestResources(
    mount.manifest,
    appRoot,
    cacheBust,
    loadOpts,
    parentModel,
    nextAncestors,
    prebuiltNamespace,
    false,
  );
  const overrideParts =
    mount.overrides !== undefined
      ? await loadManifestResources(
          mount.overrides,
          appRoot,
          cacheBust,
          toExtensionLoadOptions(appRoot, cacheBust, undefined, appGraph),
          parentModel,
          nextAncestors,
          undefined,
          false,
        )
      : undefined;
  const channels = { ...parts.channels, ...overrideParts?.channels };
  const connections = { ...parts.connections, ...overrideParts?.connections };
  const hooks = { ...parts.hooks, ...overrideParts?.hooks };
  const instructions = { ...parts.instructions, ...overrideParts?.instructions };
  const schedules = { ...parts.schedules, ...overrideParts?.schedules };
  const skills = { ...parts.skills, ...overrideParts?.skills };
  const subagents = { ...parts.subagents, ...overrideParts?.subagents };
  const tools = { ...parts.tools, ...overrideParts?.tools };
  return definedFields<InlineExtensionSpec>({
    channels: Object.keys(channels).length > 0 ? channels : undefined,
    connections: Object.keys(connections).length > 0 ? connections : undefined,
    hooks: Object.keys(hooks).length > 0 ? hooks : undefined,
    instructions: Object.keys(instructions).length > 0 ? instructions : undefined,
    schedules: Object.keys(schedules).length > 0 ? schedules : undefined,
    skills: Object.keys(skills).length > 0 ? skills : undefined,
    subagents: Object.keys(subagents).length > 0 ? subagents : undefined,
    tools: Object.keys(tools).length > 0 ? tools : undefined,
  });
}

async function loadManifestResources(
  manifest: AgentSourceManifest,
  appRoot: string,
  cacheBust: string | undefined,
  loadOpts: AuthoredModuleLoadOptions,
  parentModel: RuntimeAgentDefinition["model"] | undefined,
  ancestors: readonly (ExtensionMountEntry & { readonly mountId: string })[] = [],
  prebuiltNamespace?: string,
  isRoot = false,
) {
  const loadDefault = (modulePath: string) =>
    loadModuleDefault(modulePath, loadOpts, prebuiltNamespace);
  const instructions: Record<string, InlineInstructionsEntry> = {};
  const orderedInstructions = [...sourcesOf(manifest, "instructions")].sort((a, b) =>
    canonicalSourceSlot(a.logicalPath).localeCompare(canonicalSourceSlot(b.logicalPath)),
  );
  for (const ref of orderedInstructions) {
    const slot = canonicalSourceSlot(ref.logicalPath);
    if (ref.sourceKind === "markdown") {
      instructions[slot] = ref.definition;
    } else {
      const value = await loadDefault(join(manifest.agentRoot, ref.logicalPath));
      if (value !== undefined && value !== null) {
        instructions[slot] = value as InlineInstructionsEntry;
      }
    }
  }

  const tools: Record<string, InlineToolEntry> = {};
  for (const ref of sourcesOf(manifest, "tool")) {
    const value = await loadDefault(join(manifest.agentRoot, ref.logicalPath));
    if (value !== undefined) tools[slugOf(ref.logicalPath)] = value as InlineToolEntry;
  }

  const skills: Record<string, SkillPackageDefinition | ReturnType<typeof Object>> = {};
  for (const ref of sourcesOf(manifest, "skill")) {
    if (ref.sourceKind === "markdown") {
      skills[slugOf(ref.logicalPath)] = ref.definition;
    } else if (ref.sourceKind === "skill-package") {
      const files = await readSkillPackageFiles(ref.rootPath);
      const pkg: NamedSkillDefinition = {
        content: ref.content,
        ...(ref.deferred !== undefined && { deferred: ref.deferred }),
        description: ref.description,
        ...(Object.keys(files).length > 0 && { files }),
        ...(ref.license !== undefined && { license: ref.license }),
        ...(ref.metadata !== undefined && { metadata: ref.metadata }),
        name: ref.name,
      };
      skills[ref.name] = pkg;
    } else {
      const value = await loadDefault(join(manifest.agentRoot, ref.logicalPath));
      if (value !== undefined) skills[slugOf(ref.logicalPath)] = value as SkillPackageDefinition;
    }
  }

  const hooks: Record<
    string,
    NonNullable<RuntimeAgentDefinition["hooks"]> extends readonly (infer T)[] ? T : never
  > = {};
  for (const ref of sourcesOf(manifest, "hook")) {
    const value = await loadDefault(join(manifest.agentRoot, ref.logicalPath));
    if (value !== undefined) hooks[slugOf(ref.logicalPath)] = value as never;
  }

  const connections: Record<string, InlineConnectionEntry> = {};
  for (const ref of sourcesOf(manifest, "connection")) {
    const value = await loadDefault(join(manifest.agentRoot, ref.logicalPath));
    if (value !== undefined) connections[ref.connectionName] = value as InlineConnectionEntry;
  }

  const channels: Record<string, RuntimeChannelInput> = {};
  for (const ref of sourcesOf(manifest, "channel")) {
    const value = await loadDefault(join(manifest.agentRoot, ref.logicalPath));
    if (value !== undefined) channels[slugOf(ref.logicalPath)] = value as RuntimeChannelInput;
  }
  if (isRoot) {
    if (channels.eve === undefined || channels.home === undefined) {
      const { createDefaultRootChannels } = await import("#compiler/default-channels.js");
      const defaults = createDefaultRootChannels();
      if (channels.eve === undefined) channels.eve = defaults.eve;
      if (channels.home === undefined) channels.home = defaults.home;
    }
  }

  const schedules: Record<string, InlineScheduleEntry> = {};
  for (const ref of sourcesOf(manifest, "schedule")) {
    if (ref.sourceKind === "markdown") {
      schedules[slugOf(ref.logicalPath)] = ref.definition;
    } else {
      const value = await loadDefault(join(manifest.agentRoot, ref.logicalPath));
      if (value !== undefined) schedules[slugOf(ref.logicalPath)] = value as InlineScheduleEntry;
    }
  }

  const memory: Record<string, NonNullable<RuntimeAgentDefinition["memory"]>> = {};
  for (const ref of sourcesOf(manifest, "memory")) {
    const value = await loadDefault(join(manifest.agentRoot, ref.logicalPath));
    if (value !== undefined) memory[ref.slot] = value as never;
  }

  let sandbox: InlineSandboxDefinition | undefined;
  const sandboxRef = sourcesOf(manifest, "sandbox")[0];
  if (sandboxRef !== undefined) {
    const ns = await loadAuthoredModuleNamespace(
      join(manifest.agentRoot, sandboxRef.logicalPath),
      loadOpts,
    );
    if (ns.environment !== undefined && typeof ns.default === "function") {
      sandbox = {
        environment: ns.environment as never,
        select: ns.default as never,
      };
    } else if (ns.default !== undefined) {
      sandbox = ns.default as InlineSandboxDefinition;
    } else if (ns.environment !== undefined) {
      sandbox = ns.environment as InlineSandboxDefinition;
    }
  }

  const subagents: Record<string, InlineSubagentEntry> = {};
  for (const sub of manifest.subagents) {
    const isSingleFile = sub.entryPath !== sub.rootPath;
    if (isSingleFile) {
      const value = await loadDefault(sub.entryPath);
      if (isRemoteAgentDefinition(value)) {
        subagents[sub.subagentId] = value;
      } else if (isDynamicSentinel(value)) {
        subagents[sub.subagentId] = value as InlineSubagentEntry;
      } else if (typeof value === "object" && value !== null && "model" in value) {
        subagents[sub.subagentId] = value as RuntimeAgentDefinition;
      }
    } else {
      subagents[sub.subagentId] = await loadManifestAsAgentConfig(
        sub.manifest,
        appRoot,
        cacheBust,
        loadOpts,
        parentModel,
        ancestors,
        sub.subagentId,
      );
    }
  }

  const extensions: Record<string, InlineExtensionSpec> = {};
  for (const ext of manifest.resolvedExtensions) {
    extensions[ext.namespace] = await loadExtensionSpecFromManifest(
      manifest,
      ext,
      appRoot,
      cacheBust,
      parentModel,
      ancestors,
      loadOpts.graph,
    );
  }

  const workspaceRootEntries = manifest.sandboxWorkspaces.flatMap((w) => w.rootEntries);
  const workspaceSourcePaths = manifest.sandboxWorkspaces.map((w) => w.sourcePath);
  const workspaceSpec =
    workspaceRootEntries.length > 0 || workspaceSourcePaths.length > 0
      ? {
          rootEntries: [...new Set(workspaceRootEntries)],
          ...(workspaceSourcePaths.length > 0 && { sourcePaths: workspaceSourcePaths }),
        }
      : undefined;

  return {
    channels,
    connections,
    extensions,
    hooks,
    instructions,
    memory,
    sandbox,
    schedules,
    skills,
    subagents,
    tools,
    workspaceSpec,
  };
}

async function loadManifestAsAgentConfig(
  manifest: AgentSourceManifest,
  appRoot: string,
  cacheBust: string | undefined,
  loadOpts: AuthoredModuleLoadOptions,
  parentModel?: RuntimeAgentDefinition["model"],
  ancestors: readonly (ExtensionMountEntry & { readonly mountId: string })[] = [],
  subagentId?: string,
): Promise<RuntimeAgentDefinition> {
  const baseConfig =
    manifest.configModule !== undefined
      ? ((await loadModuleDefault(
          join(manifest.agentRoot, manifest.configModule.logicalPath),
          loadOpts,
        )) as Partial<RuntimeAgentDefinition> | undefined)
      : undefined;
  const model = baseConfig?.model ?? parentModel;
  if (model === undefined) {
    throw new Error(
      `Agent directory "${manifest.agentRoot}" is missing a model in agent.ts (defineAgent({ model: ... })).`,
    );
  }
  const isRoot = parentModel === undefined && ancestors.length === 0;
  const parts = await loadManifestResources(
    manifest,
    appRoot,
    cacheBust,
    loadOpts,
    model,
    ancestors,
    undefined,
    isRoot,
  );
  const baseRecord = (baseConfig ?? {}) as Record<string, unknown>;
  const rawCompaction = baseRecord.compaction as
    | { readonly model?: unknown; readonly threshold?: number; readonly thresholdPercent?: number }
    | undefined;
  const compaction =
    rawCompaction !== undefined
      ? definedFields({
          model: rawCompaction.model as NonNullable<RuntimeAgentDefinition["compaction"]>["model"],
          threshold: rawCompaction.threshold ?? rawCompaction.thresholdPercent,
        })
      : undefined;

  let effectiveSandbox: InlineSandboxDefinition | undefined = parts.sandbox ?? baseConfig?.sandbox;
  const mergedTools: Record<string, InlineToolEntry> = {};
  if (effectiveSandbox === undefined || baseConfig?.defaultTools !== false) {
    const { loadFrameworkDefaultSandbox, loadFrameworkDefaultTools } =
      await import("#compiler/default-channels.js");
    if (effectiveSandbox === undefined) {
      effectiveSandbox = await loadFrameworkDefaultSandbox();
    }
    if (baseConfig?.defaultTools !== false) {
      Object.assign(
        mergedTools,
        await loadFrameworkDefaultTools({
          includeAgentTool: isRoot && baseConfig?.tool !== false,
        }),
      );
    }
  }
  Object.assign(mergedTools, parts.tools, baseConfig?.tools);

  return {
    ...baseConfig,
    ...(compaction !== undefined && Object.keys(compaction).length > 0 && { compaction }),
    ...(Object.keys(parts.channels).length > 0 && {
      channels: { ...parts.channels, ...baseConfig?.channels },
    }),
    ...(Object.keys(parts.connections).length > 0 && {
      connections: { ...parts.connections, ...baseConfig?.connections },
    }),
    ...(Object.keys(parts.extensions).length > 0 && {
      extensions: { ...parts.extensions, ...baseConfig?.extensions },
    }),
    ...(Object.keys(parts.hooks).length > 0 && { hooks: parts.hooks }),
    id: baseConfig?.id ?? subagentId ?? manifest.agentId,
    ...(Object.keys(parts.instructions).length > 0 && { instructions: parts.instructions }),
    ...(Object.keys(parts.memory).length > 0 && { memory: parts.memory as never }),
    model,
    name: baseConfig?.name ?? subagentId ?? manifest.agentId,
    ...(effectiveSandbox !== undefined && { sandbox: effectiveSandbox }),
    ...(Object.keys(parts.schedules).length > 0 && {
      schedules: { ...parts.schedules, ...baseConfig?.schedules },
    }),
    ...(Object.keys(parts.skills).length > 0 && { skills: parts.skills as never }),
    ...(Object.keys(parts.subagents).length > 0 && {
      subagents: { ...parts.subagents, ...baseConfig?.subagents },
    }),
    ...(Object.keys(mergedTools).length > 0 && { tools: mergedTools }),
    ...(parts.workspaceSpec !== undefined && { workspaceSpec: parts.workspaceSpec }),
  } as RuntimeAgentDefinition;
}

export async function loadAgentConfigFromDirectory(
  agentRoot: string,
  options: LoadDirectoryAgentOptions = {},
): Promise<LoadedDirectoryAgentConfig> {
  const resolvedAgentRoot = resolve(agentRoot);
  const appRoot = resolve(options.appRoot ?? dirname(resolvedAgentRoot));
  return await runWithInProcessCompile(async () => {
    const { diagnostics, manifest: discoveredManifest } = await discoverAgent({
      agentRoot: resolvedAgentRoot,
      appRoot,
    });
    const errors = diagnostics.filter((d) => d.severity === "error");
    if (errors.length > 0) {
      throw new Error(
        `Failed to load agent from "${resolvedAgentRoot}": ${errors.map((e) => e.message).join("; ")}`,
      );
    }
    let manifest = discoveredManifest;
    if (
      options.developmentExtensions !== undefined &&
      options.developmentExtensions.enabled.length > 0
    ) {
      const devDiagnostics: CompilerDiagnostic[] = [];
      const prepared = await prepareDevelopmentExtensions({
        diagnostics: devDiagnostics,
        manifest,
        nodeId: ROOT_COMPILED_AGENT_NODE_ID,
        selection: options.developmentExtensions,
      });
      const devErrors = devDiagnostics.filter((d) => d.severity === "error");
      if (devErrors.length > 0) {
        throw new Error(
          `Failed to load development extensions for "${resolvedAgentRoot}": ${devErrors.map((e) => e.message).join("; ")}`,
        );
      }
      manifest = prepared.manifest;
    }
    const graph = createAuthoredModuleGraph(listApplicationModulePaths(manifest), {
      appRoot,
      ...(options.cacheBust !== undefined && { cacheBust: options.cacheBust }),
    });
    const loadOpts = toExtensionLoadOptions(appRoot, options.cacheBust, undefined, graph);
    const config = await loadManifestAsAgentConfig(manifest, appRoot, options.cacheBust, loadOpts);
    return {
      appRoot,
      config,
      id: config.id ?? manifest.agentId,
      name: config.name ?? manifest.agentId,
    };
  });
}
