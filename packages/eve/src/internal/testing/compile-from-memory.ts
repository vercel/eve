import { randomUUID } from "node:crypto";

import type { CompiledAgentManifest } from "#compiler/manifest.js";
import { createCompiledRuntimeModelCatalogLoader } from "#compiler/model-catalog.js";
import type { CompiledModuleMap } from "#compiler/module-map.js";
import { compileAgentSpec, type SpecExtraModule } from "#compiler/normalize-manifest.js";
import type { ModelMetadata } from "#internal/model-catalog.js";
import type { AgentDefinition } from "#public/definitions/agent.js";
import { defineSkill } from "#public/definitions/skill.js";
import type { JsonObject } from "#shared/json.js";
import { defineTool, type ToolDefinition } from "#tools/definition.js";

export interface CompileFromMemoryInput {
  readonly agent?: AgentDefinition;
  readonly name?: string;
  readonly appRoot?: string;
  readonly agentRoot?: string;
  readonly model: string;
  readonly limits?: import("#shared/agent-definition.js").AgentLimitsDefinition;
  readonly revision?: string;
  readonly modules?: readonly SpecExtraModule[];
  readonly tools?: readonly CompileFromMemoryToolInput[];
  readonly skills?: readonly CompileFromMemorySkillInput[];
}

export interface CompileFromMemoryToolInput {
  readonly name: string;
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
  readonly manifest: CompiledAgentManifest;
  readonly modelMetadata: ModelMetadata;
  readonly moduleMap: CompiledModuleMap;
}

export async function compileFromMemory(
  input: CompileFromMemoryInput,
): Promise<CompileFromMemoryResult> {
  const appRoot = input.appRoot ?? "/virtual/eve-memory-app";
  const modelCatalog = createCompiledRuntimeModelCatalogLoader(appRoot);
  const tools = Object.fromEntries(
    (input.tools ?? []).map((tool) => [
      tool.name,
      defineTool({
        ...(tool.approval !== undefined && { approval: tool.approval }),
        description: tool.description ?? `Memory test tool ${tool.name}.`,
        execute: tool.execute ?? (async () => ({ ok: true })),
        inputSchema: tool.inputSchema ?? {
          additionalProperties: true,
          type: "object",
        },
        ...(tool.label !== undefined && { label: tool.label }),
        ...(tool.outputSchema !== undefined && { outputSchema: tool.outputSchema }),
        ...(tool.toModelOutput !== undefined && { toModelOutput: tool.toModelOutput }),
      }),
    ]),
  );
  const skills = Object.fromEntries(
    (input.skills ?? []).map((skill) => [
      skill.name,
      defineSkill({
        content: skill.markdown ?? `# ${skill.name}\n`,
        description: skill.description,
      }),
    ]),
  );
  const config = input.agent ?? { limits: input.limits, model: input.model };
  const [{ manifest, moduleMap }, modelMetadata] = await Promise.all([
    compileAgentSpec(
      {
        appRoot,
        root: {
          ...config,
          model: config.model as import("#public/definitions/agent.js").AgentModelDefinition,
          name: input.name ?? "memory-agent",
          ...(Object.keys(skills).length > 0 && { skills }),
          ...(Object.keys(tools).length > 0 && { tools }),
        },
      },
      {
        ...(input.agentRoot !== undefined && { agentRoot: input.agentRoot }),
        extraModules: input.modules,
        modelCatalog,
        revision: input.revision ?? `memory-generation:${randomUUID()}`,
        sourcePrefix: `memory:${input.name ?? "memory-agent"}:`,
      },
    ),
    modelCatalog.loadModelMetadata(),
  ]);
  return { manifest, modelMetadata, moduleMap };
}
