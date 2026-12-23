import { randomUUID } from "node:crypto";

import type {
  AgentInstructionsSpec,
  AgentNodeSpec,
  AgentSandboxSpec,
  AgentSkillSpec,
  AgentSubagentSpec,
  AgentToolSpec,
} from "#compiler/agent-graph/spec.js";
import { buildAgentGraph } from "#compiler/build-agent-graph.js";
import type { HostBuildMetadata } from "#shared/host-metadata.js";
import { createCompiledRuntimeModelCatalogLoader } from "#compiler/model-catalog.js";
import type { ModelMetadata } from "#internal/model-catalog.js";
import type { AgentDefinition } from "#definitions/authoring/agent.js";
import { defineSkill } from "#definitions/authoring/skill.js";
import type { AgentGraph } from "#compiler/resolve/graph.js";
import type { ResolvedToolDefinition } from "#compiler/types.js";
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
  readonly hooks?: Readonly<Record<string, unknown>>;
  readonly instructions?: AgentInstructionsSpec;
  readonly memory?: unknown;
  readonly sandbox?: AgentSandboxSpec;
  readonly schedules?: Readonly<Record<string, unknown>>;
  readonly skills?:
    | readonly CompileFromMemorySkillInput[]
    | Readonly<Record<string, AgentSkillSpec>>;
  readonly subagents?: Readonly<Record<string, AgentSubagentSpec>>;
  readonly tools?: readonly CompileFromMemoryToolInput[] | Readonly<Record<string, AgentToolSpec>>;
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

interface CompileFromMemoryResult {
  readonly graph: AgentGraph;
  readonly hostMetadata: HostBuildMetadata;
  readonly modelMetadata: ModelMetadata;
}

export function toToolSpecRecord(
  input:
    | readonly CompileFromMemoryToolInput[]
    | readonly ResolvedToolDefinition[]
    | Readonly<Record<string, AgentToolSpec>>
    | undefined,
): Readonly<Record<string, AgentToolSpec>> | undefined {
  if (input === undefined) return undefined;
  if (!Array.isArray(input)) return input as Readonly<Record<string, AgentToolSpec>>;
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
): Readonly<Record<string, AgentSkillSpec>> | undefined {
  if (input === undefined) return undefined;
  if (!Array.isArray(input)) return input as Readonly<Record<string, AgentSkillSpec>>;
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

export async function compileFromMemory(
  input: CompileFromMemoryInput,
): Promise<CompileFromMemoryResult> {
  const appRoot = input.appRoot ?? "/virtual/eve-memory-app";
  const modelCatalog = createCompiledRuntimeModelCatalogLoader(appRoot);
  const tools = toToolSpecRecord(input.tools);
  const skills = toSkillSpecRecord(input.skills);
  const config = input.agent ?? { limits: input.limits, model: input.model };
  const root: AgentNodeSpec = {
    ...config,
    model: config.model as AgentNodeSpec["model"],
    name: input.name ?? "memory-agent",
    ...(input.channels !== undefined && { channels: input.channels }),
    ...(input.connections !== undefined && { connections: input.connections }),
    ...(input.hooks !== undefined && { hooks: input.hooks }),
    ...(input.instructions !== undefined && { instructions: input.instructions }),
    ...(input.memory !== undefined && { memory: input.memory }),
    ...(input.sandbox !== undefined && { sandbox: input.sandbox }),
    ...(input.schedules !== undefined && { schedules: input.schedules }),
    ...(skills !== undefined && { skills }),
    ...(input.subagents !== undefined && { subagents: input.subagents }),
    ...(tools !== undefined && { tools }),
  };
  const [graph, modelMetadata] = await Promise.all([
    buildAgentGraph(
      { appRoot, root },
      {
        ...(input.agentRoot !== undefined && { agentRoot: input.agentRoot }),
        modelCatalog,
        revision: input.revision ?? `memory-generation:${randomUUID()}`,
        sourcePrefix: `memory:${input.name ?? "memory-agent"}:`,
      },
    ),
    modelCatalog.loadModelMetadata(),
  ]);
  return { graph, hostMetadata: graph.hostMetadata!, modelMetadata };
}
