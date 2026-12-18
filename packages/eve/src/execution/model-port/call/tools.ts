import type { ToolCallRepairFunction, ToolSet } from "ai";

import type { StepCatalog } from "#shared/step-catalog.js";
import { CALL_TOOL_NAME, SKILL_ENTRY_NAME } from "#protocol/catalog-tools.js";
import { isNoSuchToolError } from "#execution/tool-port/tool-call-input-errors.js";
import type { HarnessToolDefinition } from "#harness/execute-tool.js";
import { buildFinalOutputTool } from "#harness/final-output.js";
import { REPLY_TOOL_NAME } from "#protocol/reply-tool.js";
import type { ModelProfile } from "#execution/model-port/model-profile.js";
import { applyLastToolCacheBreakpoint } from "#execution/model-port/prompt-cache.js";
import { buildToolSetWithProviderTools } from "#harness/tools.js";
import type { HarnessTool } from "#shared/harness-definition.js";
import { isObject } from "#shared/guards.js";
import type { JsonObject } from "#shared/json.js";
import { toModelSchema } from "#tools/schema.js";

export async function prepareModelTools(input: {
  readonly applyCacheBreakpoint?: boolean;
  readonly catalog: StepCatalog;
  readonly disabledProviderTools?: ReadonlySet<string>;
  readonly outputSchema?: JsonObject;
  readonly profile: ModelProfile;
  readonly selectedTools?: Readonly<Record<string, HarnessTool>>;
}): Promise<ToolSet> {
  const { catalog, profile, selectedTools } = input;
  const advertised =
    selectedTools === undefined
      ? catalog.advertised
      : new Map([...catalog.advertised].filter(([name]) => Object.hasOwn(selectedTools, name)));
  const describe =
    selectedTools === undefined
      ? catalog.describe
      : (definition: HarnessToolDefinition) => {
          const selectedDescription = selectedTools[definition.name]?.description;
          return selectedDescription !== undefined && selectedDescription !== definition.description
            ? selectedDescription
            : catalog.describe(definition);
        };
  const modelTools = await buildToolSetWithProviderTools({
    describe,
    disabledProviderTools: input.disabledProviderTools,
    profile,
    tools: advertised,
  });
  if (input.outputSchema !== undefined) {
    modelTools[REPLY_TOOL_NAME] = buildFinalOutputTool(input.outputSchema);
  }

  const effectiveTools =
    input.applyCacheBreakpoint !== false && profile.anthropicCache
      ? applyLastToolCacheBreakpoint(modelTools, profile.anthropicCache)
      : modelTools;
  for (const tool of Object.values(effectiveTools)) {
    tool.inputSchema = toModelSchema(tool.inputSchema, "input");
    if (tool.outputSchema !== undefined) {
      tool.outputSchema = toModelSchema(tool.outputSchema, "output");
    }
  }
  return effectiveTools;
}

export function repairDeferredToolCall(catalog: StepCatalog): ToolCallRepairFunction<ToolSet> {
  return async ({ toolCall, tools, error }) => {
    const { toolName, providerExecuted } = toolCall;
    if (
      !isNoSuchToolError(error) ||
      providerExecuted === true ||
      !Object.hasOwn(tools, CALL_TOOL_NAME) ||
      Object.hasOwn(tools, toolName) ||
      !catalog.deferred.has(toolName)
    ) {
      return null;
    }
    let input: unknown;
    try {
      input = toolCall.input.trim() === "" ? {} : JSON.parse(toolCall.input);
    } catch {
      return null;
    }
    if (!isObject(input)) return null;
    return {
      ...toolCall,
      toolName: CALL_TOOL_NAME,
      input: JSON.stringify({ name: toolName, input }),
    };
  };
}

export function endsTurnTools(catalog: StepCatalog, applies: boolean): EndsTurnTools {
  if (!applies) return new Map();
  return new Map(
    [...catalog.entries].flatMap(([name, definition]) =>
      definition.endsTurn === undefined || definition.endsTurn === false
        ? []
        : [[name, definition.endsTurn] as const],
    ),
  );
}

export function frameworkToolNames(catalog: StepCatalog): ReadonlySet<string> {
  return new Set(
    [
      ...catalog.advertised.values(),
      ...catalog.entries.values(),
      catalog.get(SKILL_ENTRY_NAME),
    ].flatMap((definition) => (definition?.frameworkTool === true ? [definition.name] : [])),
  );
}

export type EndsTurnTools = ReadonlyMap<string, NonNullable<HarnessToolDefinition["endsTurn"]>>;
