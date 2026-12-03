import { randomUUID } from "node:crypto";
import { resolve } from "node:path";

import {
  createCompiledSubagentNodeId,
  ROOT_COMPILED_AGENT_NODE_ID,
  type CompiledAgentManifest,
} from "#compiler/manifest.js";
import { createCompiledRuntimeModelCatalogLoader } from "#compiler/model-catalog.js";
import { createProgrammaticCompiledModuleMap } from "#compiler/module-map.js";
import { compileAgentManifest } from "#compiler/normalize-manifest.js";
import { isRemoteAgentDefinition } from "#compiler/normalize-subagent.js";
import {
  createAgentSourceRegistry,
  defineProgrammaticAgentSource,
  type AgentSourceRegistration,
  type AgentSourceRegistry,
  type ProgrammaticAgentModule,
} from "#compiler/source-graph.js";
import {
  createAgentSourceManifest,
  createLocalSubagentSourceRef,
  type AgentSourceManifest,
  type LocalSubagentSourceRef,
} from "#discover/manifest.js";
import { defineDynamic, isDynamicSentinel, type DynamicSentinel } from "#dynamic/definition.js";
import { wrapInProcessCompiledAgent } from "#embed/wrap-compiled-agent.js";
import { frameworkAgentSourceRegistry } from "#framework/sources/registry.js";
import { runWithInProcessCompile } from "#internal/in-process-compile-scope.js";
import { isRuntimeLanguageModel } from "#internal/runtime-model.js";
import {
  defineAgent,
  type AgentCompactionDefinition,
  type AgentExperimentalDefinition,
  type AgentLimitsDefinition,
  type AgentModelDefinition,
  type AgentReasoningDefinition,
  type AgentWorkflowDefinition,
  type DynamicSubagentResult,
} from "#public/definitions/agent.js";
import {
  defineInstructions,
  type DynamicInstructionsResult,
  type InstructionsDefinition,
} from "#public/definitions/instructions.js";
import type { RemoteAgentDefinition } from "#public/definitions/remote-agent.js";
import { defineSandbox } from "#public/definitions/sandbox.js";
import { defineSkill, type SkillDefinition } from "#public/definitions/skill.js";
import { createMemoryRuntimeCompiledArtifactsSource } from "#runtime/compiled-artifacts-source.js";
import type { SessionAgent } from "#runtime/sessions/session-agent.js";
import { isObject } from "#shared/guards.js";
import { isSandboxEnvironment, type SandboxEnvironment } from "#shared/sandbox-environment.js";
import {
  isWorkflowToolDefinition,
  readWorkflowToolEntryPoints,
  type WorkflowToolDefinition,
} from "#tools/workflow-definition.js";

export type CreateAgentInstructionEntry =
  | string
  | InstructionsDefinition
  | DynamicSentinel<DynamicInstructionsResult>;

export type CreateAgentSkillEntry =
  | SkillDefinition
  | { readonly description: string; readonly content: string }
  | DynamicSentinel<SkillDefinition | null>;

export type CreateAgentToolEntry =
  | { readonly description: string }
  | WorkflowToolDefinition
  | DynamicSentinel<unknown>;

export type CreateAgentSandboxInput =
  | SandboxEnvironment
  | { readonly environment?: SandboxEnvironment; readonly default: unknown }
  | ((...args: never[]) => unknown);

export interface CreateAgentBaseInput {
  readonly model: AgentModelDefinition;
  readonly modelContextWindowTokens?: number;
  readonly instructions?: CreateAgentInstructionEntry | readonly CreateAgentInstructionEntry[];
  readonly tools?: Readonly<Record<string, CreateAgentToolEntry>>;
  readonly skills?: Readonly<Record<string, CreateAgentSkillEntry>>;
  readonly hooks?: Readonly<Record<string, unknown>>;
  readonly sandbox?: CreateAgentSandboxInput;
  readonly subagents?: Readonly<Record<string, CreateSubagentEntry>>;
  readonly limits?: AgentLimitsDefinition;
  readonly compaction?: AgentCompactionDefinition;
  readonly reasoning?: AgentReasoningDefinition;
  readonly experimental?: AgentExperimentalDefinition;
}

export interface CreateSubagentInput extends CreateAgentBaseInput {
  readonly description: string;
}

export type CreateSubagentEntry =
  | CreateSubagentInput
  | RemoteAgentDefinition
  | DynamicSentinel<DynamicSubagentResult>;

export interface CreateAgentInput extends CreateAgentBaseInput {
  readonly name?: string;
  readonly appRoot?: string;
  readonly connections?: Readonly<Record<string, unknown>>;
  readonly channels?: Readonly<Record<string, unknown>>;
  readonly schedules?: Readonly<Record<string, unknown>>;
  readonly memory?: unknown;
  readonly workflow?: AgentWorkflowDefinition;
  readonly sourceRegistries?: readonly AgentSourceRegistry[];
}

function toRecordModules(
  folder: string,
  entries: Readonly<Record<string, unknown>> | undefined,
  transform?: (value: unknown, key: string) => unknown,
): ProgrammaticAgentModule[] {
  if (entries === undefined) return [];
  return Object.entries(entries).map(([key, value]) => ({
    loadNamespace: async () => ({
      default: transform === undefined ? value : transform(value, key),
    }),
    logicalPath: `${folder}/${key}.ts`,
  }));
}

function scopeWorkflowToolEntry(entry: unknown, workflowIdPrefix: string): unknown {
  if (!isObject(entry) || !isWorkflowToolDefinition(entry)) return entry;
  const [entryPoint] = readWorkflowToolEntryPoints(entry);
  if (entryPoint === undefined) return entry;
  const fn = Reflect.get(entry, entryPoint);
  if (typeof fn !== "function" || typeof Reflect.get(fn, "workflowId") === "string") return entry;
  const wrappedFn = Object.assign((...args: unknown[]) => fn(...args), {
    workflowId: `${workflowIdPrefix}:${entryPoint}`,
  });
  return Object.assign(Object.create(Object.getPrototypeOf(entry)), entry, {
    [entryPoint]: wrappedFn,
  });
}

function toInstructionModules(
  instructions: CreateAgentBaseInput["instructions"],
): ProgrammaticAgentModule[] {
  if (instructions === undefined) return [];
  const entries = Array.isArray(instructions) ? instructions : [instructions];
  return entries.map((entry, index) => {
    const slot = String(index).padStart(2, "0");
    const value =
      typeof entry === "string"
        ? defineInstructions({ content: entry })
        : isDynamicSentinel(entry)
          ? entry
          : defineInstructions(entry);
    return {
      loadNamespace: async () => ({ default: value }),
      logicalPath: `instructions/${slot}.ts`,
    };
  });
}

function toSandboxModule(sandbox: CreateAgentSandboxInput | undefined): ProgrammaticAgentModule[] {
  if (sandbox === undefined) return [];
  if (isSandboxEnvironment(sandbox)) {
    const selector = defineSandbox(() => sandbox.open());
    return [
      {
        loadNamespace: async () => ({ default: selector, environment: sandbox }),
        logicalPath: "sandbox.ts",
      },
    ];
  }
  if (typeof sandbox === "function") {
    return [{ loadNamespace: async () => ({ default: sandbox }), logicalPath: "sandbox.ts" }];
  }
  return [
    {
      loadNamespace: async () => ({
        default: sandbox.default,
        ...(sandbox.environment !== undefined && { environment: sandbox.environment }),
      }),
      logicalPath: "sandbox.ts",
    },
  ];
}

function buildNodeTree(input: {
  readonly agentId: string;
  readonly appRoot: string;
  readonly config: CreateAgentBaseInput & {
    readonly connections?: Readonly<Record<string, unknown>>;
    readonly channels?: Readonly<Record<string, unknown>>;
    readonly schedules?: Readonly<Record<string, unknown>>;
    readonly memory?: unknown;
    readonly workflow?: AgentWorkflowDefinition;
    readonly description?: string;
  };
  readonly isRoot: boolean;
  readonly nodeId: string;
  readonly registrations: AgentSourceRegistration[];
  readonly revision: string;
}): AgentSourceManifest {
  const { config, isRoot, nodeId, registrations, revision } = input;
  const resolvedModel = isRuntimeLanguageModel(config.model)
    ? defineDynamic(() => ({
        model: config.model,
        modelContextWindowTokens: config.modelContextWindowTokens ?? 200_000,
      }))
    : config.model;
  const agentDefinition = defineAgent({
    model: resolvedModel,
    ...(!isRuntimeLanguageModel(config.model) &&
      config.modelContextWindowTokens !== undefined && {
        modelContextWindowTokens: config.modelContextWindowTokens,
      }),
    ...(config.description !== undefined && { description: config.description }),
    ...(config.limits !== undefined && { limits: config.limits }),
    ...(config.compaction !== undefined && { compaction: config.compaction }),
    ...(config.reasoning !== undefined && { reasoning: config.reasoning }),
    ...(config.workflow !== undefined && { workflow: config.workflow }),
    ...(config.experimental !== undefined && { experimental: config.experimental }),
  } as Parameters<typeof defineAgent>[0]);

  const modules: ProgrammaticAgentModule[] = [
    {
      loadNamespace: async () => ({ default: agentDefinition }),
      logicalPath: "agent.ts",
    },
    ...toInstructionModules(config.instructions),
    ...toRecordModules("tools", config.tools, (entry, key) =>
      scopeWorkflowToolEntry(entry, `${revision}:${nodeId}:tools/${key}`),
    ),
    ...toRecordModules("skills", config.skills, (entry) =>
      isDynamicSentinel(entry)
        ? entry
        : defineSkill(entry as { readonly description: string; readonly content: string }),
    ),
    ...toRecordModules("hooks", config.hooks),
    ...toRecordModules("connections", config.connections),
    ...toRecordModules("channels", config.channels),
    ...toRecordModules("schedules", config.schedules),
    ...(config.memory !== undefined
      ? [{ loadNamespace: async () => ({ default: config.memory }), logicalPath: "memory.ts" }]
      : []),
    ...toSandboxModule(config.sandbox),
  ];

  registrations.push({
    applyTo: isRoot ? "root" : { nodeId },
    source: defineProgrammaticAgentSource({
      id: `programmatic:${nodeId}`,
      modules,
      revision,
    }),
  });

  const subagents: LocalSubagentSourceRef[] = [];
  for (const [subName, subEntry] of Object.entries(config.subagents ?? {})) {
    const logicalPath = `subagents/${subName}`;
    const subNodeId = createCompiledSubagentNodeId(nodeId, logicalPath);

    if (isRemoteAgentDefinition(subEntry) || isDynamicSentinel(subEntry)) {
      registrations.push({
        applyTo: { nodeId: subNodeId },
        source: defineProgrammaticAgentSource({
          id: `programmatic:${subNodeId}`,
          modules: [
            { loadNamespace: async () => ({ default: subEntry }), logicalPath: "agent.ts" },
          ],
          revision,
        }),
      });
      subagents.push(
        createLocalSubagentSourceRef({
          logicalPath,
          manifest: createAgentSourceManifest({ agentId: subName, appRoot: input.appRoot }),
          subagentId: subName,
        }),
      );
      continue;
    }

    const childManifest = buildNodeTree({
      agentId: subName,
      appRoot: input.appRoot,
      config: subEntry,
      isRoot: false,
      nodeId: subNodeId,
      registrations,
      revision,
    });
    subagents.push(
      createLocalSubagentSourceRef({
        logicalPath,
        manifest: childManifest,
        subagentId: subName,
      }),
    );
  }

  return createAgentSourceManifest({
    agentId: input.agentId,
    appRoot: input.appRoot,
    subagents,
  });
}

function stripSkillFiles<
  T extends { readonly skills: readonly CompiledAgentManifest["skills"][number][] },
>(node: T): T {
  return { ...node, skills: node.skills.map(({ files: _files, ...skill }) => skill) };
}

function withoutSkillFiles(manifest: CompiledAgentManifest): CompiledAgentManifest {
  return {
    ...stripSkillFiles(manifest),
    subagents: manifest.subagents.map((subagent) =>
      subagent.configResolver === undefined
        ? { ...subagent, agent: stripSkillFiles(subagent.agent) }
        : {
            ...subagent,
            agent: stripSkillFiles(subagent.agent),
            configResolver: subagent.configResolver,
          },
    ),
  };
}

export async function createAgent(input: CreateAgentInput): Promise<SessionAgent> {
  const instanceId = randomUUID();
  const appRoot = resolve(input.appRoot ?? process.cwd());
  const agentId = input.name ?? "agent";
  const revision = `programmatic:${instanceId}`;
  const registrations: AgentSourceRegistration[] = [];

  const discovered = buildNodeTree({
    agentId,
    appRoot,
    config: input,
    isRoot: true,
    nodeId: ROOT_COMPILED_AGENT_NODE_ID,
    registrations,
    revision,
  });

  const registry = createAgentSourceRegistry(registrations);
  const extraRegistries = input.sourceRegistries ?? [];
  const modelCatalog = createCompiledRuntimeModelCatalogLoader(appRoot);
  const manifest = withoutSkillFiles(
    await runWithInProcessCompile(() =>
      compileAgentManifest(discovered, {
        modelCatalog,
        sourceRegistries: [registry, ...extraRegistries],
      }),
    ),
  );
  const modelMetadata = await modelCatalog.loadModelMetadata();
  const moduleMap = await createProgrammaticCompiledModuleMap(manifest, [
    frameworkAgentSourceRegistry,
    registry,
    ...extraRegistries,
  ]);
  const compiledArtifactsSource = createMemoryRuntimeCompiledArtifactsSource({
    appRoot,
    id: revision,
    manifest,
    metadata: null,
    modelMetadata,
    moduleMap,
    sandboxAppRoot: appRoot,
  });

  return await wrapInProcessCompiledAgent({
    appRoot,
    compiledArtifactsSource,
  });
}
