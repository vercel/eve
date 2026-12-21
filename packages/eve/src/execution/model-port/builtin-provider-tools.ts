import { jsonSchema, type JSONSchema7, type ToolSet } from "ai";

import {
  WEB_SEARCH_ANTHROPIC_OUTPUT_SCHEMA,
  WEB_SEARCH_GOOGLE_OUTPUT_SCHEMA,
  WEB_SEARCH_OPENAI_OUTPUT_SCHEMA,
} from "#execution/model-port/provider-tool-schemas.js";
import type { JsonObject } from "#shared/json.js";

const OPENAI_WEB_SEARCH_INPUT_SCHEMA: JSONSchema7 = {
  $schema: "http://json-schema.org/draft-07/schema#",
  type: "object",
  properties: {},
  additionalProperties: false,
};

const ANTHROPIC_WEB_SEARCH_INPUT_SCHEMA: JSONSchema7 = {
  $schema: "http://json-schema.org/draft-07/schema#",
  type: "object",
  properties: {
    query: { type: "string" },
  },
  required: ["query"],
  additionalProperties: false,
};

const GOOGLE_SEARCH_INPUT_SCHEMA: JSONSchema7 = {
  $schema: "http://json-schema.org/draft-07/schema#",
  type: "object",
  properties: {
    queries: {
      type: "array",
      items: { type: "string" },
    },
  },
  additionalProperties: {},
};

function createProviderTool(input: {
  readonly id: `${string}.${string}`;
  readonly inputSchema: JSONSchema7;
  readonly outputSchema: JsonObject;
  readonly supportsDeferredResults?: boolean;
}): ToolSet[string] {
  return {
    type: "provider",
    isProviderExecuted: true,
    id: input.id,
    args: {},
    inputSchema: jsonSchema(input.inputSchema),
    outputSchema: jsonSchema(input.outputSchema as JSONSchema7),
    onInputStart: undefined,
    onInputDelta: undefined,
    onInputAvailable: undefined,
    supportsDeferredResults: input.supportsDeferredResults,
  } as ToolSet[string];
}

export const builtinProviderTools = {
  openai: async () =>
    createProviderTool({
      id: "openai.web_search",
      inputSchema: OPENAI_WEB_SEARCH_INPUT_SCHEMA,
      outputSchema: WEB_SEARCH_OPENAI_OUTPUT_SCHEMA,
    }),
  anthropic: async () =>
    createProviderTool({
      id: "anthropic.web_search_20250305",
      inputSchema: ANTHROPIC_WEB_SEARCH_INPUT_SCHEMA,
      outputSchema: WEB_SEARCH_ANTHROPIC_OUTPUT_SCHEMA,
      supportsDeferredResults: true,
    }),
  google: async () =>
    createProviderTool({
      id: "google.google_search",
      inputSchema: GOOGLE_SEARCH_INPUT_SCHEMA,
      outputSchema: WEB_SEARCH_GOOGLE_OUTPUT_SCHEMA,
    }),
};
