import { randomUUID } from "node:crypto";

import { loadFrameworkDefaultTools } from "#compiler/default-channels.js";
import { createCompiledRuntimeModelCatalogLoader } from "#compiler/model-catalog.js";
import type { ResolvedToolDefinition } from "#compiler/types.js";
import type { AgentDefinition } from "#definitions/authoring/agent.js";
import { defineSkill } from "#definitions/authoring/skill.js";
import type {
  CreateAgentInput,
  CreateAgentInstructionEntry,
  CreateAgentSandboxInput,
  CreateAgentSkillEntry,
  CreateAgentToolEntry,
  CreateSubagentEntry,
} from "#embed/create-agent.js";
import type { RuntimeAgentDefinition } from "#hosts/runtime/blueprint.js";
import {
  createMinimalHostMetadata,
  sessionAgentFromConfig,
} from "#hosts/runtime/lower-agent-config.js";
export { createMinimalHostMetadata };
import {
  createMemoryRuntimeCompiledArtifactsSource,
  type RuntimeCompiledArtifactsSource,
} from "#execution/session/runtime-artifacts-source.js";
import type { SessionAgent } from "#execution/session/session-agent.js";
import type { ModelMetadata } from "#internal/model-catalog.js";
import type { HostBuildMetadata } from "#shared/host-metadata.js";
import type { JsonObject } from "#shared/json.js";
import { defineTool, type ToolDefinition } from "#tools/definition.js";
import { serializeInputSchema, serializeOutputSchema } from "#tools/schema.js";

export interface CompileFromMemoryInput {
  readonly agent?: AgentDefinition;
  readonly name?: string;
  readonly appRoot?: string;
  readonly agentRoot?: string;
  readonly model: string;
  readonly limits?: import("#shared/agent-definition.js").AgentLimitsDefinition;
  readonly revision?: string;
  readonly channels?: Readonly<Record<string, unknown>>;
  readonly connections?: Readonly<Record<string, unknown>>;
  readonly extensions?: RuntimeAgentDefinition["extensions"];
  readonly hooks?: Readonly<Record<string, unknown>>;
  readonly instructions?:
    | CreateAgentInstructionEntry
    | readonly CreateAgentInstructionEntry[]
    | Readonly<Record<string, CreateAgentInstructionEntry>>;
  readonly memory?: unknown;
  readonly sandbox?: CreateAgentSandboxInput;
  readonly schedules?: Readonly<Record<string, unknown>>;
  readonly skills?:
    | readonly CompileFromMemorySkillInput[]
    | Readonly<Record<string, CreateAgentSkillEntry>>;
  readonly subagents?: Readonly<Record<string, CreateSubagentEntry | unknown>>;
  readonly tools?:
    | readonly CompileFromMemoryToolInput[]
    | Readonly<Record<string, CreateAgentToolEntry>>;
}

export interface CompileFromMemoryToolInput {
  readonly name: string;
  readonly title?: ToolDefinition["title"];
  readonly annotations?: ToolDefinition["annotations"];
  readonly description?: string;
  readonly inputSchema?: JsonObject | null;
  readonly outputSchema?: JsonObject;
  readonly execute?: ToolDefinition["execute"];
  readonly label?: ToolDefinition["label"];
  readonly approval?: ToolDefinition["approval"];
  readonly toModelOutput?: ToolDefinition["toModelOutput"];
}

export interface CompileFromMemorySkillInput {
  readonly name: string;
  readonly description: string;
  readonly markdown?: string;
}

export interface CompileFromMemoryResult {
  readonly agent: SessionAgent;
  readonly agentConfig: RuntimeAgentDefinition;
  readonly appRoot: string;
  readonly compiledArtifactsSource: RuntimeCompiledArtifactsSource;
  readonly hostMetadata: HostBuildMetadata;
  readonly modelMetadata: ModelMetadata;
}

export function toToolSpecRecord(
  input:
    | readonly CompileFromMemoryToolInput[]
    | readonly ResolvedToolDefinition[]
    | Readonly<Record<string, CreateAgentToolEntry>>
    | undefined,
): Readonly<Record<string, CreateAgentToolEntry>> | undefined {
  if (input === undefined) return undefined;
  if (!Array.isArray(input)) return input as Readonly<Record<string, CreateAgentToolEntry>>;
  if (input.length === 0) return undefined;
  return Object.fromEntries(
    input.map((tool) => {
      const inputSchema =
        "owner" in tool
          ? (serializeInputSchema(tool.inputSchema) ?? {
              additionalProperties: true,
              type: "object",
            })
          : (tool.inputSchema ?? {
              additionalProperties: true,
              type: "object",
            });
      const outputSchema =
        "owner" in tool ? serializeOutputSchema(tool.outputSchema) : tool.outputSchema;
      const label =
        tool.label === undefined || tool.label === false
          ? tool.label
          : "owner" in tool
            ? tool.label.start === undefined
              ? undefined
              : { start: tool.label.start }
            : tool.label;
      return [
        tool.name,
        defineTool({
          ...(tool.annotations !== undefined && { annotations: tool.annotations }),
          ...(tool.approval !== undefined && { approval: tool.approval }),
          description: tool.description ?? `Memory test tool ${tool.name}.`,
          execute: tool.execute ?? (async () => ({ ok: true })),
          inputSchema,
          ...(label !== undefined && { label }),
          ...(outputSchema !== undefined && { outputSchema }),
          ...(tool.title !== undefined && { title: tool.title }),
          ...(tool.toModelOutput !== undefined && { toModelOutput: tool.toModelOutput }),
        }),
      ];
    }),
  );
}

function toSkillSpecRecord(
  input: CompileFromMemoryInput["skills"],
): Readonly<Record<string, CreateAgentSkillEntry>> | undefined {
  if (input === undefined) return undefined;
  if (!Array.isArray(input)) return input as Readonly<Record<string, CreateAgentSkillEntry>>;
  if (input.length === 0) return undefined;
  return Object.fromEntries(
    input.map((skill) => [
      skill.name,
      defineSkill({
        content: skill.markdown ?? `# ${skill.name}\n`,
        description: skill.description,
      }),
    ]),
  );
}

export function toSubagentSpecRecord(
  input: CompileFromMemoryInput["subagents"],
): Readonly<Record<string, unknown>> | undefined {
  if (input === undefined) return undefined;
  return Object.fromEntries(
    Object.entries(input).map(([name, entry]) => {
      if (typeof entry === "object" && entry !== null) {
        const kind = Reflect.get(entry, "kind") as unknown;
        if (kind === "local" && "spec" in entry) {
          return [name, Reflect.get(entry, "spec") as unknown];
        }
        if (kind === "dynamic" && "resolver" in entry) {
          return [name, Reflect.get(entry, "resolver") as unknown];
        }
      }
      return [name, entry];
    }),
  );
}

export async function compileFromMemory(
  input: CompileFromMemoryInput,
): Promise<CompileFromMemoryResult> {
  const appRoot = input.appRoot ?? "/virtual/eve-memory-app";
  const name = input.name ?? "memory-agent";
  const modelCatalog = createCompiledRuntimeModelCatalogLoader(appRoot);
  const modelMetadata = await modelCatalog.loadModelMetadata();
  const authoredTools = toToolSpecRecord(input.tools);
  const tools =
    input.agent?.defaultTools === false
      ? authoredTools
      : {
          ...(await loadFrameworkDefaultTools({ includeAgentTool: true })),
          ...authoredTools,
        };
  const skills = toSkillSpecRecord(input.skills);
  const config = input.agent ?? { limits: input.limits, model: input.model };
  const sandbox =
    input.sandbox !== undefined &&
    typeof input.sandbox === "object" &&
    input.sandbox !== null &&
    "default" in input.sandbox
      ? input.sandbox.environment !== undefined
        ? { environment: input.sandbox.environment, select: input.sandbox.default }
        : input.sandbox.default
      : input.sandbox;
  const agentConfig = {
    ...config,
    id: name,
    model: config.model as CreateAgentInput["model"],
    name,
    ...(input.channels !== undefined && { channels: input.channels }),
    ...(input.connections !== undefined && { connections: input.connections }),
    ...(input.hooks !== undefined && { hooks: input.hooks }),
    ...(input.instructions !== undefined && { instructions: input.instructions }),
    ...(input.memory !== undefined && { memory: input.memory }),
    ...(sandbox !== undefined && { sandbox }),
    ...(input.extensions !== undefined && { extensions: input.extensions }),
    ...(input.schedules !== undefined && { schedules: input.schedules }),
    ...(skills !== undefined && { skills }),
    ...(input.subagents !== undefined && { subagents: toSubagentSpecRecord(input.subagents) }),
    ...(tools !== undefined && { tools }),
  } as RuntimeAgentDefinition;
  const hostMetadata = createMinimalHostMetadata({
    agentConfig,
    agentName: name,
    agentRoot: input.agentRoot,
    appRoot,
  });
  const compiledArtifactsSource = createMemoryRuntimeCompiledArtifactsSource({
    agentConfig,
    appRoot,
    hostMetadata,
    id: `compile-from-memory:${name}:${randomUUID()}`,
    metadata: null,
    modelMetadata,
  });
  const agent = sessionAgentFromConfig(agentConfig, {
    appRoot,
    compiledArtifactsSource,
    hostMetadata,
    id: name,
    modelMetadata: async () => modelMetadata,
    name,
    revision: input.revision ?? `memory-generation:${randomUUID()}`,
  });
  return {
    agent,
    agentConfig,
    appRoot,
    compiledArtifactsSource,
    hostMetadata,
    modelMetadata,
  };
}
