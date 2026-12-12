import { jsonSchema, type JSONSchema7, type ToolSet } from "ai";

import {
  WEB_SEARCH_ANTHROPIC_OUTPUT_SCHEMA,
  WEB_SEARCH_GOOGLE_OUTPUT_SCHEMA,
  WEB_SEARCH_OPENAI_OUTPUT_SCHEMA,
} from "#execution/model-port/provider-tool-schemas.js";
import type { JsonObject } from "#shared/json.js";

const EMPTY_OBJECT_INPUT_SCHEMA: JSONSchema7 = {
  $schema: "http://json-schema.org/draft-07/schema#",
  additionalProperties: false,
  properties: {},
  type: "object",
};

const QUERY_OBJECT_INPUT_SCHEMA: JSONSchema7 = {
  $schema: "http://json-schema.org/draft-07/schema#",
  additionalProperties: false,
  properties: { query: { type: "string" } },
  required: ["query"],
  type: "object",
};

function createProviderWebSearchTool(input: {
  readonly id: `${string}.${string}`;
  readonly inputSchema: JSONSchema7;
  readonly outputSchema: JsonObject;
  readonly supportsDeferredResults?: boolean;
}): ToolSet[string] {
  return {
    args: {},
    id: input.id,
    inputSchema: jsonSchema(input.inputSchema),
    isProviderExecuted: true,
    outputSchema: jsonSchema(input.outputSchema as JSONSchema7),
    ...(input.supportsDeferredResults !== undefined && {
      supportsDeferredResults: input.supportsDeferredResults,
    }),
    type: "provider",
  } as ToolSet[string];
}

export const builtinProviderTools = {
  openai: async () =>
    createProviderWebSearchTool({
      id: "openai.web_search",
      inputSchema: EMPTY_OBJECT_INPUT_SCHEMA,
      outputSchema: WEB_SEARCH_OPENAI_OUTPUT_SCHEMA,
    }),
  anthropic: async () =>
    createProviderWebSearchTool({
      id: "anthropic.web_search_20250305",
      inputSchema: QUERY_OBJECT_INPUT_SCHEMA,
      outputSchema: WEB_SEARCH_ANTHROPIC_OUTPUT_SCHEMA,
      supportsDeferredResults: true,
    }),
  google: async () =>
    createProviderWebSearchTool({
      id: "google.google_search",
      inputSchema: EMPTY_OBJECT_INPUT_SCHEMA,
      outputSchema: WEB_SEARCH_GOOGLE_OUTPUT_SCHEMA,
    }),
};
