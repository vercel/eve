import type { JSONSchema7, jsonSchema as JsonSchemaFn, ToolSet } from "ai";

import {
  WEB_SEARCH_ANTHROPIC_OUTPUT_SCHEMA,
  WEB_SEARCH_GOOGLE_OUTPUT_SCHEMA,
  WEB_SEARCH_OPENAI_OUTPUT_SCHEMA,
} from "#execution/model-port/provider-tool-schemas.js";
import type { JsonObject } from "#shared/json.js";

function withOutputSchema(
  tool: ToolSet[string],
  schema: JsonObject,
  jsonSchema: typeof JsonSchemaFn,
): ToolSet[string] {
  return {
    ...tool,
    outputSchema: jsonSchema(schema as JSONSchema7),
  } as ToolSet[string];
}

export const builtinProviderTools = {
  openai: async () => {
    const [{ openai }, { jsonSchema }] = await Promise.all([
      import("#compiled/@ai-sdk/openai/index.js"),
      import("ai"),
    ]);
    return withOutputSchema(
      openai.tools.webSearch({}) as ToolSet[string],
      WEB_SEARCH_OPENAI_OUTPUT_SCHEMA,
      jsonSchema,
    );
  },
  anthropic: async () => {
    const [{ anthropic }, { jsonSchema }] = await Promise.all([
      import("#compiled/@ai-sdk/anthropic/index.js"),
      import("ai"),
    ]);
    return withOutputSchema(
      anthropic.tools.webSearch_20250305() as ToolSet[string],
      WEB_SEARCH_ANTHROPIC_OUTPUT_SCHEMA,
      jsonSchema,
    );
  },
  google: async () => {
    const [{ google }, { jsonSchema }] = await Promise.all([
      import("#compiled/@ai-sdk/google/index.js"),
      import("ai"),
    ]);
    return withOutputSchema(
      google.tools.googleSearch({}) as ToolSet[string],
      WEB_SEARCH_GOOGLE_OUTPUT_SCHEMA,
      jsonSchema,
    );
  },
};
