import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";

import {
  type CodeAgentDefinition,
  defineAgent as defineCodeAgent,
} from "#definitions/code-agent.js";
import { discoverAgent } from "#discover/discover-agent.js";
import {
  type AgentSourceKind,
  type AgentSourceManifest,
  type InstructionsSourceRef,
  sourcesOf,
} from "#discover/manifest.js";
import { type DynamicContext, dynamicEvaluate, isDynamicSentinel } from "#dynamic/definition.js";
import { type AgentDefinition, isDefinedAgent } from "#public/definitions/agent.js";
import type { SkillDefinition } from "#public/definitions/skill.js";
import type { SessionAgent } from "#runtime/sessions/session-agent.js";
import type { PublicAgentDynamicModelResult } from "#shared/agent-definition.js";
import type { ModuleSourceRef } from "#shared/source-ref.js";
import type { ToolDefinition } from "#tools/definition.js";
import { isWorkflowToolDefinition } from "#tools/workflow-definition.js";

// oxlint-disable-next-line typescript/no-explicit-any -- any tool, whatever its input and output.
type AnyTool = ToolDefinition<any, any>;

const NEEDS_A_BUILD: Partial<Record<AgentSourceKind, string>> = {
  channel: "channels are routes a deployment serves",
  hook: "hooks have no defineAgent field yet",
  memory: "memory has no defineAgent field yet",
  sandbox: "its sandbox template is prepared at build time",
  schedule: "schedules are crons a deployment registers",
};

export async function loadAgent(
  agentRoot: string,
  options: { readonly appRoot?: string } = {},
): Promise<SessionAgent> {
  const appRoot = options.appRoot ?? dirname(agentRoot);
  const { diagnostics, manifest } = await discoverAgent({ agentRoot, appRoot });
  const errors = diagnostics.filter((diagnostic) => diagnostic.severity === "error");
  if (errors.length > 0) {
    throw new Error(
      `The agent at ${agentRoot} has errors: ${errors.map((error) => error.message).join("; ")}`,
    );
  }
  return await agentOf(manifest, manifest.agentId);
}

async function agentOf(manifest: AgentSourceManifest, name: string): Promise<SessionAgent> {
  refuseWhatNeedsABuild(manifest);
  const config = await configOf(manifest);
  const instructions = sourcesOf(manifest, "instructions");
  if (instructions.length > 1) {
    throw new Error(`${where(manifest)}: more than one instructions file needs the agent's build.`);
  }
  const [instruction] = instructions;
  const loadedInstructions =
    instruction === undefined ? undefined : await instructionsOf(manifest, instruction);
  const configModel = config.model;
  const model: CodeAgentDefinition["model"] = isDynamicSentinel(configModel)
    ? (ctx) => dynamicEvaluate(configModel)(ctx) as Promise<PublicAgentDynamicModelResult>
    : (configModel as PublicAgentDynamicModelResult);
  const definition: CodeAgentDefinition = {
    connections: Object.fromEntries(
      sourcesOf(manifest, "connection").map((source) => [
        slugOf(source),
        lazy<unknown>(manifest, source),
      ]),
    ),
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
    name,
    skills: Object.fromEntries(
      sourcesOf(manifest, "skill").map((source) => {
        switch (source.sourceKind) {
          case "markdown":
            return [slugOf(source), source.definition];
          case "module":
            return [slugOf(source), lazy<SkillDefinition | null>(manifest, source)];
          default:
            throw new Error(
              `${where(manifest)}: a skill package (${source.logicalPath}) needs the agent's build.`,
            );
        }
      }),
    ),
    tools: Object.fromEntries(
      sourcesOf(manifest, "tool").map((source) => [slugOf(source), lazyTool(manifest, source)]),
    ),
  };
  return defineCodeAgent(definition);
}

function refuseWhatNeedsABuild(manifest: AgentSourceManifest): void {
  for (const source of manifest.sources) {
    const kind = Object.keys(NEEDS_A_BUILD).find(
      (candidate) => sourcesOf({ sources: [source] }, candidate as AgentSourceKind).length > 0,
    ) as AgentSourceKind | undefined;
    if (kind !== undefined) {
      throw new Error(
        `${where(manifest)}: ${source.logicalPath} needs the agent's build (eve build): ${NEEDS_A_BUILD[kind]}.`,
      );
    }
  }
  if (manifest.subagents.length > 0) {
    throw new Error(
      `${where(manifest)}: subagents need the agent's build (eve build): subagents have no defineAgent field yet.`,
    );
  }
  if (manifest.extensions.length > 0) {
    throw new Error(
      `${where(manifest)}: extensions need the agent's build (eve build): they mount compiled packages.`,
    );
  }
  if (manifest.sandboxWorkspaces.length > 0) {
    throw new Error(
      `${where(manifest)}: sandbox/workspace/ needs the agent's build (eve build): it's copied into the template.`,
    );
  }
}

async function configOf(manifest: AgentSourceManifest): Promise<AgentDefinition> {
  if (manifest.configModule === undefined) {
    throw new Error(`${where(manifest)}: an agent loaded from a directory needs its agent.ts.`);
  }
  const value = await importExport(manifest, manifest.configModule);
  if (isDynamicSentinel(value) || !isDefinedAgent(value)) {
    throw new Error(
      `${where(manifest)}: ${manifest.configModule.logicalPath} must export defineAgent({ ... }); a dynamic subagent needs the agent's build.`,
    );
  }
  return value;
}

function lazy<T>(manifest: AgentSourceManifest, source: ModuleSourceRef) {
  let loaded: Promise<unknown> | undefined;
  return async (ctx: DynamicContext): Promise<T> => {
    const value = await (loaded ??= importExport(manifest, source));
    return (isDynamicSentinel(value) ? await dynamicEvaluate(value)(ctx) : value) as T;
  };
}

async function instructionsOf(
  manifest: AgentSourceManifest,
  source: InstructionsSourceRef,
): Promise<CodeAgentDefinition["instructions"] | null> {
  const value =
    source.sourceKind === "markdown" ? source.definition : await importExport(manifest, source);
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
    throw new Error(
      `${where(manifest)}: ${source.logicalPath} gives instructions for the user's turn, which need the agent's build.`,
    );
  }
  return content;
}

function lazyTool(manifest: AgentSourceManifest, source: ModuleSourceRef) {
  const load = lazy<AnyTool | null>(manifest, source);
  return async (ctx: DynamicContext) => {
    const tool = await load(ctx);
    if (isWorkflowToolDefinition(tool)) {
      throw new Error(
        `${where(manifest)}: ${source.logicalPath} is a workflow tool, which needs the agent's build (eve build): Workflow transforms its steps.`,
      );
    }
    return tool;
  };
}

async function importExport(manifest: AgentSourceManifest, source: ModuleSourceRef) {
  const namespace = (await import(
    pathToFileURL(join(manifest.agentRoot, source.logicalPath)).href
  )) as Record<string, unknown>;
  return namespace[source.exportName ?? "default"];
}

function slugOf(source: { readonly logicalPath: string }): string {
  const base = source.logicalPath.split("/").at(-1)!;
  return base.includes(".") ? base.slice(0, base.lastIndexOf(".")) : base;
}

const where = (manifest: AgentSourceManifest) => `The agent at ${manifest.agentRoot}`;
