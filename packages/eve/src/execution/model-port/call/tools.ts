import { REPLY_TOOL_NAME } from "#protocol/reply-tool.js";
import {
  wrapLanguageModel,
  type JSONSchema7,
  type LanguageModel,
  type ToolCallRepairFunction,
  type ToolSet,
} from "ai";

import type { WebSearchProviderPort } from "#context/core-host.js";
import type { StepCatalog } from "#shared/step-catalog.js";
import { isNoSuchToolError } from "#execution/tool-port/tool-call-input-errors.js";
import type { HarnessToolDefinition } from "#harness/execute-tool.js";
import {
  applyLastToolCacheBreakpoint,
  GEMINI_MODEL_ID,
  modelIdentity,
  resolveBaseModelProfile,
  type ModelProfile,
} from "#execution/model-port/prompt-cache.js";
import { buildToolSetWithProviderTools } from "#harness/tools.js";
import type { HarnessTool } from "#shared/harness-definition.js";
import { isObject } from "#shared/guards.js";
import { parseJsonObject, type JsonObject } from "#shared/json.js";
import { resolveLocalRef, schemaResourceOf } from "#tools/json-schema-refs.js";
import { toModelSchema } from "#tools/schema.js";
import { resolveDefaultLanguageModel } from "./model.js";

export function withGeminiToolSchemas(model: LanguageModel): LanguageModel {
  if (!GEMINI_MODEL_ID.test(modelIdentity(model).modelId)) return model;
  const { provider } = resolveBaseModelProfile(model);
  if (provider !== "google" && provider !== "vertex") return model;
  const target = resolveDefaultLanguageModel(model);
  if (!target) return model;
  return wrapLanguageModel({
    model: target,
    middleware: {
      async transformParams({ params }) {
        return {
          ...params,
          tools: params.tools?.map((tool) =>
            tool.type === "function"
              ? { ...tool, inputSchema: geminiInputSchema(tool.inputSchema) }
              : tool,
          ),
        };
      },
    },
  });
}

const geminiSchemas = new WeakMap<JSONSchema7, JSONSchema7>();

function geminiInputSchema(schema: JSONSchema7): JSONSchema7 {
  const cached = geminiSchemas.get(schema);
  if (cached) return cached;
  const root = parseJsonObject(schema);
  function visit(node: unknown, resource: JsonObject, ancestors: readonly unknown[] = []) {
    if (!isObject(node)) return;
    const scope = schemaResourceOf(node, resource);
    const path = [...ancestors, node];
    const extra = node.additionalProperties;
    if (
      isObject(extra) &&
      typeof extra.$ref === "string" &&
      extra.$ref.startsWith("#") &&
      path.includes(resolveLocalRef(schemaResourceOf(extra, scope), extra.$ref))
    ) {
      delete extra.$ref;
      if (!Object.keys(extra).length) delete node.additionalProperties;
    }
    visit(extra, scope, path);
    visit(node.items, scope);
    for (const key of ["anyOf", "oneOf", "allOf"]) {
      const variants = node[key];
      if (Array.isArray(variants)) for (const variant of variants) visit(variant, scope, path);
    }
    for (const key of ["definitions", "$defs", "properties"]) {
      const children = node[key];
      if (isObject(children)) for (const child of Object.values(children)) visit(child, scope);
    }
  }
  visit(root, root);
  geminiSchemas.set(schema, root as JSONSchema7);
  return root as JSONSchema7;
}

export async function prepareModelTools(input: {
  readonly applyCacheBreakpoint?: boolean;
  readonly catalog: StepCatalog;
  readonly disabledProviderTools?: ReadonlySet<string>;
  readonly profile: ModelProfile;
  readonly selectedTools?: Readonly<Record<string, HarnessTool>>;
  readonly webSearchProvider?: WebSearchProviderPort;
}): Promise<ToolSet> {
  const { catalog, profile, selectedTools } = input;
  const advertised =
    selectedTools === undefined
      ? catalog.advertised
      : new Map(
          [...catalog.advertised].filter(
            ([name]) => name === REPLY_TOOL_NAME || Object.hasOwn(selectedTools, name),
          ),
        );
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
    ...(input.webSearchProvider !== undefined && { webSearchProvider: input.webSearchProvider }),
  });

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
      !catalog.routes?.size ||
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
    for (const [routeName, route] of catalog.routes) {
      if (!Object.hasOwn(tools, routeName)) continue;
      const candidate = route.repair
        ? route.repair(toolName, input as JsonObject)
        : { input, name: toolName };
      if (candidate === undefined) continue;
      const resolved = catalog.resolve({ input: candidate, toolName: routeName });
      if (resolved?.call.toolName === toolName) {
        return {
          ...toolCall,
          input: JSON.stringify(candidate),
          toolName: routeName,
        };
      }
    }
    return null;
  };
}

export function endsTurnTools(catalog: StepCatalog, applies: boolean): EndsTurnTools {
  return new Map(
    [...catalog.entries].flatMap(([name, definition]) =>
      definition.endsTurn === undefined ||
      definition.endsTurn === false ||
      (!applies && name !== REPLY_TOOL_NAME)
        ? []
        : [[name, definition.endsTurn] as const],
    ),
  );
}

export function frameworkToolNames(catalog: StepCatalog): ReadonlySet<string> {
  return new Set(
    [...catalog.advertised.values(), ...catalog.entries.values()].flatMap((definition) =>
      definition.frameworkTool === true ? [definition.name] : [],
    ),
  );
}

export type EndsTurnTools = ReadonlyMap<string, NonNullable<HarnessToolDefinition["endsTurn"]>>;
