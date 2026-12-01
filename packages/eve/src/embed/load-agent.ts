import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";

import {
  type DevelopmentExtensionSelection,
  prepareDevelopmentExtensions,
} from "#compiler/development-extensions.js";
import { ROOT_COMPILED_AGENT_NODE_ID } from "#compiler/manifest.js";
import {
  type CodeAgentDefinition,
  defineAgent as defineCodeAgent,
} from "#definitions/code-agent.js";
import { eve } from "#definitions/defaults.js";
import { dynamicSubagentDefinitionOf, subagentNodeId } from "#definitions/delegation.js";
import { hookDefinition } from "#definitions/hooks.js";
import { instructionsDefinition, type StaticInstruction } from "#definitions/instructions.js";
import type { Definition } from "#definitions/definition.js";
import { discoverAgent } from "#discover/discover-agent.js";
import { type AgentSourceManifest, type MemorySourceRef, sourcesOf } from "#discover/manifest.js";
import { type DynamicContext, dynamicEvaluate, isDynamicSentinel } from "#dynamic/definition.js";
import { importReloadableModule } from "#embed/import-ts-module.js";
import { NeedsBuildError } from "#embed/needs-build-error.js";
import { memoryDefinition, memoryToolsDefinition } from "#memory/definition.js";
import { type AgentDefinition, isDefinedAgent } from "#public/definitions/agent.js";
import type { SandboxSelector } from "#public/definitions/sandbox.js";
import type { SkillDefinition } from "#public/definitions/skill.js";
import type { MemoryDefinition } from "#public/memory/index.js";
import {
  codeSandbox,
  type CodeSandbox,
  type CodeSandboxEnvironment,
} from "#runtime/sandbox/code-sandbox.js";
import type { SessionAgent } from "#runtime/sessions/session-agent.js";
import type { ResolvedHookDefinition, ResolvedMemoryDefinition } from "#runtime/types.js";
import type { PublicAgentDynamicModelResult } from "#shared/agent-definition.js";
import type { ModuleSourceRef } from "#shared/source-ref.js";
import type { ToolDefinition } from "#tools/definition.js";
import { isWorkflowToolDefinition } from "#tools/workflow-definition.js";

// oxlint-disable-next-line typescript/no-explicit-any -- any tool, whatever its input and output.
type AnyTool = ToolDefinition<any, any>;

export interface LoadAgentOptions {
  readonly appRoot?: string;
  readonly developmentExtensions?: DevelopmentExtensionSelection;
  readonly sandbox?: CodeSandbox;
  readonly extraSubagents?: Readonly<Record<string, SessionAgent>>;
  readonly cacheBust?: string;
  readonly version?: string;
}

export async function loadAgent(
  agentRoot: string,
  options: LoadAgentOptions = {},
): Promise<SessionAgent> {
  const appRoot = options.appRoot ?? dirname(agentRoot);
  const { diagnostics, manifest: discovered } = await discoverAgent({ agentRoot, appRoot });
  const errors = diagnostics.filter((diagnostic) => diagnostic.severity === "error");
  if (errors.length > 0) {
    throw new Error(
      `The agent at ${agentRoot} has errors: ${errors.map((error) => error.message).join("; ")}`,
    );
  }
  const manifest =
    options.developmentExtensions !== undefined
      ? (
          await prepareDevelopmentExtensions({
            diagnostics: [],
            manifest: discovered,
            nodeId: ROOT_COMPILED_AGENT_NODE_ID,
            selection: options.developmentExtensions,
          })
        ).manifest
      : discovered;
  return await agentOf(manifest, { isRoot: true, name: manifest.agentId }, { ...options, appRoot });
}

async function agentOf(
  manifest: AgentSourceManifest,
  identity: { readonly isRoot: boolean; readonly name: string; readonly nodeId?: string },
  options: LoadAgentOptions & { readonly appRoot: string },
): Promise<SessionAgent> {
  refuseWhatNeedsABuild(manifest);
  const loadedConfig = await configOf(manifest, options.appRoot, options.cacheBust);
  if (loadedConfig.kind === "dynamic" && identity.isRoot) {
    throw new NeedsBuildError(
      `${where(manifest)}: ${manifest.configModule?.logicalPath ?? "agent.ts"} must export defineAgent({ ... }) for the root agent.`,
      { logicalPath: manifest.configModule?.logicalPath, reason: "dynamic-root-agent" },
    );
  }
  const config = loadedConfig.kind === "static" ? loadedConfig.config : undefined;
  if (config?.tool !== undefined && config.tool !== true) {
    throw new NeedsBuildError(
      `${where(manifest)}: "tool: ${JSON.stringify(config.tool)}" needs the agent's build: an agent defined in code exposes each subagent as a tool.`,
      { logicalPath: manifest.configModule?.logicalPath, reason: "subagent-tool-config" },
    );
  }
  const sources = [...manifest.resolvedExtensions.map((mount) => mount.manifest), manifest];
  const { dynamicDefinitions: instructionDefinitions, staticInstructions } =
    await loadAllInstructions(sources, options.appRoot, options.cacheBust);
  const subagents: Record<string, SessionAgent> = {
    ...(identity.isRoot ? options.extraSubagents : undefined),
  };
  const dynamicSubagentDefinitions: Definition[] = [];
  for (const sourceManifest of sources) {
    for (const subagent of sourceManifest.subagents) {
      const loadedSubagent = await loadSubagent(subagent.manifest, subagent.subagentId, options);
      if (loadedSubagent.kind === "static") {
        subagents[subagent.subagentId] = loadedSubagent.agent;
      } else {
        dynamicSubagentDefinitions.push(
          dynamicSubagentDefinitionOf(
            subagent.subagentId,
            loadedSubagent.agent,
            loadedSubagent.evaluate,
          ),
        );
      }
    }
  }
  const hooks = (
    await Promise.all(
      sources.map((sourceManifest) =>
        loadHooks(sourceManifest, options.appRoot, options.cacheBust),
      ),
    )
  ).flat();
  const memory = (
    await Promise.all(
      sources.map((sourceManifest) =>
        loadMemory(sourceManifest, options.appRoot, options.cacheBust),
      ),
    )
  ).flat();
  const resolvedSandbox =
    options.sandbox ??
    (await loadCustomSandbox(manifest, options.appRoot, options.cacheBust, !identity.isRoot));
  const staticModel = loadedConfig.kind === "static" ? loadedConfig.config.model : undefined;
  const model: CodeAgentDefinition["model"] =
    loadedConfig.kind === "dynamic"
      ? async (ctx) => {
          const resolved = await loadedConfig.evaluate(ctx);
          if (resolved == null) {
            throw new Error(`Subagent "${identity.name}" is disabled for this session.`);
          }
          const subModel = resolved.model;
          return (
            isDynamicSentinel(subModel) ? await dynamicEvaluate(subModel)(ctx) : subModel
          ) as PublicAgentDynamicModelResult;
        }
      : isDynamicSentinel(staticModel)
        ? (ctx) => dynamicEvaluate(staticModel)(ctx) as Promise<PublicAgentDynamicModelResult>
        : (staticModel as PublicAgentDynamicModelResult);
  const defaultDefinitions =
    config?.defaultTools === false
      ? []
      : eve.defaults({
          sandbox: resolvedSandbox,
          without: identity.isRoot ? [] : ["agent"],
        });
  const connections: Record<string, (ctx: DynamicContext) => Promise<unknown>> = {};
  const skills: Record<
    string,
    SkillDefinition | ((ctx: DynamicContext) => Promise<SkillDefinition | null>)
  > = {};
  const tools: Record<string, (ctx: DynamicContext) => Promise<AnyTool | null>> = {};
  for (const sourceManifest of sources) {
    for (const source of sourcesOf(sourceManifest, "connection")) {
      connections[slugOf(source)] = lazy<unknown>(
        sourceManifest,
        source,
        options.appRoot,
        options.cacheBust,
      );
    }
    for (const source of sourcesOf(sourceManifest, "skill")) {
      if (source.sourceKind === "markdown") {
        skills[slugOf(source)] = source.definition;
      } else if (source.sourceKind === "module") {
        skills[slugOf(source)] = lazy<SkillDefinition | null>(
          sourceManifest,
          source,
          options.appRoot,
          options.cacheBust,
        );
      } else {
        skills[source.name] = {
          content: source.content,
          deferred: source.deferred,
          description: source.description,
        };
      }
    }
    for (const source of sourcesOf(sourceManifest, "tool")) {
      tools[slugOf(source)] = lazyTool(sourceManifest, source, options.appRoot, options.cacheBust);
    }
  }
  const definition: CodeAgentDefinition = {
    connections,
    definitions: [...defaultDefinitions, ...instructionDefinitions, ...dynamicSubagentDefinitions],
    description: config?.description,
    files:
      hooks.length === 0 && memory.length === 0
        ? undefined
        : {
            dynamicSubagents: [],
            hooks,
            memory,
            scheduleTools: [],
          },
    limits:
      config?.limits === undefined
        ? undefined
        : {
            sessionTimeoutMs: config.limits.sessionTimeoutMs,
            sessionUsage: config.limits.sessionUsage,
          },
    model,
    modelCallsPerStep: config?.experimental?.workflow?.modelCallsPerStep,
    name: identity.name,
    nodeId: identity.nodeId,
    sandbox: resolvedSandbox,
    skills,
    staticInstructions: staticInstructions.length === 0 ? undefined : staticInstructions,
    subagents,
    tools,
    version: options.version,
  };
  return defineCodeAgent(definition);
}

function refuseWhatNeedsABuild(manifest: AgentSourceManifest): void {
  if (manifest.extensions.length > manifest.resolvedExtensions.length) {
    throw new NeedsBuildError(
      `${where(manifest)}: extensions need the agent's build (eve build): they mount compiled packages.`,
      { reason: "extension" },
    );
  }
}

async function loadHooks(
  manifest: AgentSourceManifest,
  appRoot: string,
  cacheBust: string | undefined,
) {
  const definitions = [];
  for (const source of sourcesOf(manifest, "hook")) {
    const value = await importExport(manifest, source, appRoot, cacheBust);
    if (value === null || value === undefined || typeof value !== "object") continue;
    const events =
      "events" in value && typeof value.events === "object" && value.events !== null
        ? (value.events as ResolvedHookDefinition["events"])
        : (value as ResolvedHookDefinition["events"]);
    definitions.push(
      hookDefinition({
        events,
        logicalPath: source.logicalPath,
        slug: slugOf(source),
        sourceId: source.sourceId,
        sourceKind: "module",
      }),
    );
  }
  return definitions;
}

async function loadMemory(
  manifest: AgentSourceManifest,
  appRoot: string,
  cacheBust: string | undefined,
) {
  const definitions = [];
  for (const source of sourcesOf(manifest, "memory") as readonly MemorySourceRef[]) {
    const value = (await importExport(manifest, source, appRoot, cacheBust)) as
      | MemoryDefinition
      | undefined;
    if (value === null || value === undefined || typeof value !== "object") continue;
    const resolved: ResolvedMemoryDefinition = {
      ...source,
      ...value,
      offersTools: true,
      slot: source.slot,
    };
    definitions.push(memoryDefinition(resolved));
    definitions.push(memoryToolsDefinition(resolved));
  }
  return definitions;
}

async function loadCustomSandbox(
  manifest: AgentSourceManifest,
  appRoot: string,
  cacheBust: string | undefined,
  allowParentInheritance: boolean,
): Promise<CodeSandbox | undefined> {
  const sandboxes = sourcesOf(manifest, "sandbox");
  if (sandboxes.length === 0) return undefined;
  const source = sandboxes[0]!;
  const entryPath = join(manifest.agentRoot, source.logicalPath);
  const namespace =
    cacheBust === undefined
      ? ((await import(pathToFileURL(entryPath).href)) as Record<string, unknown>)
      : await importReloadableModule({ appRoot, cacheBust, entryPath });
  const selector = namespace.default as (SandboxSelector & Record<symbol, unknown>) | undefined;
  const environment = namespace.environment as CodeSandboxEnvironment | undefined;
  if (
    allowParentInheritance &&
    (selector === undefined ||
      Symbol.for("eve.sandbox-parent-definition") in Object(selector) ||
      environment === undefined)
  ) {
    return undefined;
  }
  if (selector === undefined || environment === undefined) {
    throw new NeedsBuildError(
      `${where(manifest)}: ${source.logicalPath} needs the agent's build (eve build): only independent sandboxes with an exported environment can load without a build.`,
      { logicalPath: source.logicalPath, reason: "sandbox" },
    );
  }
  const workspaceEntries = manifest.sandboxWorkspaces.map((entry) => entry.logicalPath);
  return codeSandbox(environment, {
    appRoot,
    revision: cacheBust === undefined ? "code:sandbox" : `code:sandbox:${cacheBust}`,
    selector,
    workspaceEntries,
  });
}

async function loadSubagent(
  manifest: AgentSourceManifest,
  name: string,
  options: LoadAgentOptions & { readonly appRoot: string },
): Promise<
  | { readonly kind: "static"; readonly agent: SessionAgent }
  | {
      readonly kind: "dynamic";
      readonly agent: SessionAgent;
      readonly evaluate: (ctx: DynamicContext) => Promise<AgentDefinition | null>;
    }
> {
  const loadedConfig = await configOf(manifest, options.appRoot, options.cacheBust);
  const agent = await agentOf(
    manifest,
    { isRoot: false, name, nodeId: subagentNodeId(name) },
    options,
  );
  if (loadedConfig.kind === "dynamic") {
    return { agent, evaluate: loadedConfig.evaluate, kind: "dynamic" };
  }
  return { agent, kind: "static" };
}

type LoadedConfig =
  | { readonly kind: "static"; readonly config: AgentDefinition }
  | {
      readonly kind: "dynamic";
      readonly evaluate: (ctx: DynamicContext) => Promise<AgentDefinition | null>;
    };

async function configOf(
  manifest: AgentSourceManifest,
  appRoot: string,
  cacheBust: string | undefined,
): Promise<LoadedConfig> {
  if (manifest.configModule === undefined) {
    throw new Error(`${where(manifest)}: an agent loaded from a directory needs its agent.ts.`);
  }
  const value = await importExport(manifest, manifest.configModule, appRoot, cacheBust);
  if (isDynamicSentinel(value)) {
    const evalFn = dynamicEvaluate(value);
    return {
      evaluate: async (ctx) => (await evalFn(ctx)) as AgentDefinition | null,
      kind: "dynamic",
    };
  }
  if (!isDefinedAgent(value)) {
    throw new NeedsBuildError(
      `${where(manifest)}: ${manifest.configModule.logicalPath} must export defineAgent({ ... }).`,
      { logicalPath: manifest.configModule.logicalPath, reason: "invalid-agent-config" },
    );
  }
  return { config: value, kind: "static" };
}

function lazy<T>(
  manifest: AgentSourceManifest,
  source: ModuleSourceRef,
  appRoot: string,
  cacheBust: string | undefined,
) {
  let loaded: Promise<unknown> | undefined;
  return async (ctx: DynamicContext): Promise<T> => {
    const value = await (loaded ??= importExport(manifest, source, appRoot, cacheBust));
    return (isDynamicSentinel(value) ? await dynamicEvaluate(value)(ctx) : value) as T;
  };
}

async function loadAllInstructions(
  manifests: readonly AgentSourceManifest[],
  appRoot: string,
  cacheBust: string | undefined,
): Promise<{
  readonly dynamicDefinitions: readonly Definition[];
  readonly staticInstructions: readonly StaticInstruction[];
}> {
  const staticInstructions: StaticInstruction[] = [];
  const dynamicDefinitions: Definition[] = [];
  for (const manifest of manifests) {
    for (const source of sourcesOf(manifest, "instructions")) {
      const value =
        source.sourceKind === "markdown"
          ? source.definition
          : await importExport(manifest, source, appRoot, cacheBust);
      if (isDynamicSentinel(value)) {
        dynamicDefinitions.push(
          instructionsDefinition({
            evaluate: dynamicEvaluate(value),
            kind: "instructions",
            logicalPath: source.logicalPath,
            slug: slugOf(source),
            sourceId: source.sourceId,
            sourceKind: "module",
          }),
        );
        continue;
      }
      if (value === null || value === undefined) continue;
      if (typeof value === "string") {
        staticInstructions.push({
          content: value,
          name: slugOf(source),
          owner: { kind: "application" },
          role: "system",
        });
        continue;
      }
      const { content, role } = value as {
        readonly content: string;
        readonly role?: "system" | "user";
      };
      staticInstructions.push({
        content,
        name: slugOf(source),
        owner: { kind: "application" },
        role: role ?? "system",
      });
    }
  }
  return { dynamicDefinitions, staticInstructions };
}

function lazyTool(
  manifest: AgentSourceManifest,
  source: ModuleSourceRef,
  appRoot: string,
  cacheBust: string | undefined,
) {
  const load = lazy<AnyTool | null>(manifest, source, appRoot, cacheBust);
  return async (ctx: DynamicContext) => {
    const tool = await load(ctx);
    if (isWorkflowToolDefinition(tool)) {
      throw new NeedsBuildError(
        `${where(manifest)}: ${source.logicalPath} is a workflow tool, which needs the agent's build (eve build): Workflow transforms its steps.`,
        { logicalPath: source.logicalPath, reason: "workflow-tool" },
      );
    }
    return tool;
  };
}

async function importExport(
  manifest: AgentSourceManifest,
  source: ModuleSourceRef,
  appRoot: string,
  cacheBust: string | undefined,
) {
  const entryPath = join(manifest.agentRoot, source.logicalPath);
  const namespace =
    cacheBust === undefined
      ? ((await import(pathToFileURL(entryPath).href)) as Record<string, unknown>)
      : await importReloadableModule({
          appRoot,
          cacheBust,
          entryPath,
        });
  return namespace[source.exportName ?? "default"];
}

function slugOf(source: { readonly logicalPath: string }): string {
  const base = source.logicalPath.split("/").at(-1)!;
  return base.includes(".") ? base.slice(0, base.lastIndexOf(".")) : base;
}

const where = (manifest: AgentSourceManifest) => `The agent at ${manifest.agentRoot}`;
