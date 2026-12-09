import { jsonSchema, type JSONSchema7, type ToolSet } from "ai";

import type { ProviderToolAdapter } from "#execution/core-host.js";
import {
  WEB_SEARCH_ANTHROPIC_OUTPUT_SCHEMA,
  WEB_SEARCH_GOOGLE_OUTPUT_SCHEMA,
  WEB_SEARCH_OPENAI_OUTPUT_SCHEMA,
  WEB_SEARCH_TOOL_NAME,
} from "#execution/model-port/provider-tool-schemas.js";
import type { JsonObject } from "#shared/json.js";

function withOutputSchema(tool: ToolSet[string], schema: JsonObject): ToolSet[string] {
  return {
    ...tool,
    outputSchema: jsonSchema(schema as JSONSchema7),
  } as ToolSet[string];
}

export const builtinProviderTools: ReadonlyMap<string, ProviderToolAdapter> = new Map([
  [
    "openai",
    {
      backend: "openai",
      createTool: async () => {
        const { openai } = await import("#compiled/@ai-sdk/openai/index.js");
        return withOutputSchema(
          openai.tools.webSearch({}) as ToolSet[string],
          WEB_SEARCH_OPENAI_OUTPUT_SCHEMA,
        );
      },
      frameworkToolName: WEB_SEARCH_TOOL_NAME,
      upstreamTypes: ["web_search", "web_search_call.action.sources"],
    },
  ],
  [
    "anthropic",
    {
      backend: "anthropic",
      createTool: async () => {
        const { anthropic } = await import("#compiled/@ai-sdk/anthropic/index.js");
        return withOutputSchema(
          anthropic.tools.webSearch_20250305() as ToolSet[string],
          WEB_SEARCH_ANTHROPIC_OUTPUT_SCHEMA,
        );
      },
      frameworkToolName: WEB_SEARCH_TOOL_NAME,
      upstreamTypes: ["web_search_20250305"],
    },
  ],
  [
    "google",
    {
      backend: "google",
      createTool: async () => {
        const { google } = await import("#compiled/@ai-sdk/google/index.js");
        return withOutputSchema(
          google.tools.googleSearch({}) as ToolSet[string],
          WEB_SEARCH_GOOGLE_OUTPUT_SCHEMA,
        );
      },
      frameworkToolName: WEB_SEARCH_TOOL_NAME,
      upstreamTypes: [],
    },
  ],
]);
