import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";

import {
  type CodeAgentDefinition,
  defineAgent as defineCodeAgent,
} from "#definitions/code-agent.js";
import { eve } from "#definitions/defaults.js";
import { subagentNodeId } from "#definitions/delegation.js";
import { hookDefinition } from "#definitions/hooks.js";
import { discoverAgent } from "#discover/discover-agent.js";
import {
  type AgentSourceManifest,
  type InstructionsSourceRef,
  type MemorySourceRef,
  sourcesOf,
} from "#discover/manifest.js";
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
  const { diagnostics, manifest } = await discoverAgent({ agentRoot, appRoot });
  const errors = diagnostics.filter((diagnostic) => diagnostic.severity === "error");
  if (errors.length > 0) {
    throw new Error(
      `The agent at ${agentRoot} has errors: ${errors.map((error) => error.message).join("; ")}`,
    );
  }
  return await agentOf(manifest, { isRoot: true, name: manifest.agentId }, { ...options, appRoot });
}

async function agentOf(
  manifest: AgentSourceManifest,
  identity: { readonly isRoot: boolean; readonly name: string; readonly nodeId?: string },
  options: LoadAgentOptions & { readonly appRoot: string },
): Promise<SessionAgent> {
  refuseWhatNeedsABuild(manifest);
  const config = await configOf(manifest, options.cacheBust);
  if (config.tool !== undefined && config.tool !== true) {
    throw new NeedsBuildError(
      `${where(manifest)}: "tool: ${JSON.stringify(config.tool)}" needs the agent's build: an agent defined in code exposes each subagent as a tool.`,
      { logicalPath: manifest.configModule?.logicalPath, reason: "subagent-tool-config" },
    );
  }
  const instructions = sourcesOf(manifest, "instructions");
  if (instructions.length > 1) {
    throw new NeedsBuildError(
      `${where(manifest)}: more than one instructions file needs the agent's build.`,
      { reason: "multiple-instructions" },
    );
  }
  const [instruction] = instructions;
  const loadedInstructions =
    instruction === undefined
      ? undefined
      : await instructionsOf(manifest, instruction, options.cacheBust);
  const subagents: Record<string, SessionAgent> = {
    ...(identity.isRoot ? options.extraSubagents : undefined),
  };
  for (const subagent of manifest.subagents) {
    subagents[subagent.subagentId] = await agentOf(
      subagent.manifest,
      {
        isRoot: false,
        name: subagent.subagentId,
        nodeId: subagentNodeId(subagent.subagentId),
      },
      options,
    );
  }
  const hooks = await loadHooks(manifest, options.cacheBust);
  const memory = await loadMemory(manifest, options.cacheBust);
  const resolvedSandbox =
    options.sandbox ?? (await loadCustomSandbox(manifest, options.appRoot, options.cacheBust));
  const configModel = config.model;
  const model: CodeAgentDefinition["model"] = isDynamicSentinel(configModel)
    ? (ctx) => dynamicEvaluate(configModel)(ctx) as Promise<PublicAgentDynamicModelResult>
    : (configModel as PublicAgentDynamicModelResult);
  const defaultDefinitions =
    config.defaultTools === false
      ? []
      : eve.defaults({
          sandbox: resolvedSandbox,
          without: identity.isRoot ? [] : ["agent"],
        });
  const definition: CodeAgentDefinition = {
    connections: Object.fromEntries(
      sourcesOf(manifest, "connection").map((source) => [
        slugOf(source),
        lazy<unknown>(manifest, source, options.cacheBust),
      ]),
    ),
    definitions: defaultDefinitions,
    description: config.description,
    files:
      hooks.length === 0 && memory.length === 0
        ? undefined
        : {
            dynamicSubagents: [],
            hooks,
            memory,
            scheduleTools: [],
          },
    instructions: loadedInstructions === null ? undefined : loadedInstructions,
    limits:
      config.limits === undefined
        ? undefined
        : {
            sessionTimeoutMs: config.limits.sessionTimeoutMs,
            sessionUsage: config.limits.sessionUsage,
          },
    model,
    modelCallsPerStep: config.experimental?.workflow?.modelCallsPerStep,
    name: identity.name,
    nodeId: identity.nodeId,
    sandbox: resolvedSandbox,
    skills: Object.fromEntries(
      sourcesOf(manifest, "skill").map((source) => {
        switch (source.sourceKind) {
          case "markdown":
            return [slugOf(source), source.definition];
          case "module":
            return [
              slugOf(source),
              lazy<SkillDefinition | null>(manifest, source, options.cacheBust),
            ];
          default:
            throw new NeedsBuildError(
              `${where(manifest)}: a skill package (${source.logicalPath}) needs the agent's build.`,
              { logicalPath: source.logicalPath, reason: "skill-package" },
            );
        }
      }),
    ),
    subagents,
    tools: Object.fromEntries(
      sourcesOf(manifest, "tool").map((source) => [
        slugOf(source),
        lazyTool(manifest, source, options.cacheBust),
      ]),
    ),
    version: options.version,
  };
  return defineCodeAgent(definition);
}

function refuseWhatNeedsABuild(manifest: AgentSourceManifest): void {
  if (manifest.extensions.length > 0) {
    throw new NeedsBuildError(
      `${where(manifest)}: extensions need the agent's build (eve build): they mount compiled packages.`,
      { reason: "extension" },
    );
  }
}

async function loadHooks(manifest: AgentSourceManifest, cacheBust: string | undefined) {
  const definitions = [];
  for (const source of sourcesOf(manifest, "hook")) {
    const value = await importExport(manifest, source, cacheBust);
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

async function loadMemory(manifest: AgentSourceManifest, cacheBust: string | undefined) {
  const definitions = [];
  for (const source of sourcesOf(manifest, "memory") as readonly MemorySourceRef[]) {
    const value = (await importExport(manifest, source, cacheBust)) as MemoryDefinition | undefined;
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
): Promise<CodeSandbox | undefined> {
  const sandboxes = sourcesOf(manifest, "sandbox");
  if (sandboxes.length === 0) return undefined;
  const source = sandboxes[0]!;
  const entryPath = join(manifest.agentRoot, source.logicalPath);
  const namespace =
    cacheBust === undefined
      ? ((await import(pathToFileURL(entryPath).href)) as Record<string, unknown>)
      : await importReloadableModule({ appRoot, cacheBust, entryPath });
  const selector = namespace.default as SandboxSelector | undefined;
  const environment = namespace.environment as CodeSandboxEnvironment | undefined;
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

async function configOf(
  manifest: AgentSourceManifest,
  cacheBust: string | undefined,
): Promise<AgentDefinition> {
  if (manifest.configModule === undefined) {
    throw new Error(`${where(manifest)}: an agent loaded from a directory needs its agent.ts.`);
  }
  const value = await importExport(manifest, manifest.configModule, cacheBust);
  if (isDynamicSentinel(value) || !isDefinedAgent(value)) {
    throw new NeedsBuildError(
      `${where(manifest)}: ${manifest.configModule.logicalPath} must export defineAgent({ ... }); a dynamic subagent needs the agent's build.`,
      { logicalPath: manifest.configModule.logicalPath, reason: "dynamic-subagent" },
    );
  }
  return value;
}

function lazy<T>(
  manifest: AgentSourceManifest,
  source: ModuleSourceRef,
  cacheBust: string | undefined,
) {
  let loaded: Promise<unknown> | undefined;
  return async (ctx: DynamicContext): Promise<T> => {
    const value = await (loaded ??= importExport(manifest, source, cacheBust));
    return (isDynamicSentinel(value) ? await dynamicEvaluate(value)(ctx) : value) as T;
  };
}

async function instructionsOf(
  manifest: AgentSourceManifest,
  source: InstructionsSourceRef,
  cacheBust: string | undefined,
): Promise<CodeAgentDefinition["instructions"] | null> {
  const value =
    source.sourceKind === "markdown"
      ? source.definition
      : await importExport(manifest, source, cacheBust);
  if (isDynamicSentinel(value)) {
    const evaluate = dynamicEvaluate(value);
    return async (ctx) => systemContentOf(manifest, source, await evaluate(ctx));
  }
  return systemContentOf(manifest, source, value);
}

function systemContentOf(
  manifest: AgentSourceManifest,
  source: InstructionsSourceRef,
  value: unknown,
): string | null {
  if (value === null || typeof value === "string") return value;
  const { content, role } = value as { readonly content: string; readonly role?: string };
  if (role !== undefined && role !== "system") {
    throw new NeedsBuildError(
      `${where(manifest)}: ${source.logicalPath} gives instructions for the user's turn, which need the agent's build.`,
      { logicalPath: source.logicalPath, reason: "user-instructions" },
    );
  }
  return content;
}

function lazyTool(
  manifest: AgentSourceManifest,
  source: ModuleSourceRef,
  cacheBust: string | undefined,
) {
  const load = lazy<AnyTool | null>(manifest, source, cacheBust);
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
  cacheBust: string | undefined,
) {
  const entryPath = join(manifest.agentRoot, source.logicalPath);
  const namespace =
    cacheBust === undefined
      ? ((await import(pathToFileURL(entryPath).href)) as Record<string, unknown>)
      : await importReloadableModule({
          appRoot: dirname(manifest.agentRoot),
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
