import { asSchema, jsonSchema, type LanguageModel } from "ai";
import { MockLanguageModelV3 } from "ai/test";
import { describe, expect, it } from "vitest";

import { buildToolSetWithProviderTools } from "#execution/model-port/call/tools.js";
import { resolveModelProfile } from "#execution/model-port/model-profile.js";
import {
  WEB_SEARCH_ANTHROPIC_OUTPUT_SCHEMA,
  WEB_SEARCH_EXA_OUTPUT_SCHEMA,
  WEB_SEARCH_GOOGLE_OUTPUT_SCHEMA,
  WEB_SEARCH_OPENAI_OUTPUT_SCHEMA,
  WEB_SEARCH_PARALLEL_OUTPUT_SCHEMA,
} from "#execution/model-port/provider-tool-schemas.js";
import type { HarnessToolDefinition } from "#harness/execute-tool.js";
import type { HarnessToolMap } from "#harness/types.js";
import type { JsonObject } from "#shared/json.js";

function directModel(provider: string): LanguageModel {
  return new MockLanguageModelV3({ provider });
}

function describeTool(definition: HarnessToolDefinition): string {
  return definition.description;
}

function getOutputJsonSchema(tool: unknown): unknown {
  return (tool as { outputSchema: { jsonSchema: unknown } }).outputSchema.jsonSchema;
}

describe("buildToolSetWithProviderTools", () => {
  it.each([
    ["openai/gpt-5.4", WEB_SEARCH_EXA_OUTPUT_SCHEMA],
    ["anthropic/claude-opus-4.6", WEB_SEARCH_EXA_OUTPUT_SCHEMA],
    [directModel("openai.chat"), WEB_SEARCH_OPENAI_OUTPUT_SCHEMA],
    [directModel("anthropic.messages"), WEB_SEARCH_ANTHROPIC_OUTPUT_SCHEMA],
    [directModel("google.generative-ai"), WEB_SEARCH_GOOGLE_OUTPUT_SCHEMA],
    ["mistral/mistral-large", WEB_SEARCH_EXA_OUTPUT_SCHEMA],
  ] satisfies Array<readonly [LanguageModel, JsonObject]>)(
    "injects the selected web_search provider output schema",
    async (model, expectedOutputSchema) => {
      const tools: HarnessToolMap = new Map<string, HarnessToolDefinition>([
        [
          "web_search",
          {
            behavior: {
              availability: [],
              handling: { kind: "provider-tool", provider: "exa" },
            },
            description: "Web search.",
            inputSchema: jsonSchema({}),
            name: "web_search",
          },
        ],
      ]);

      const result = await buildToolSetWithProviderTools({
        profile: resolveModelProfile(model),
        describe: describeTool,
        tools,
      });

      expect(getOutputJsonSchema(result.web_search)).toEqual(expectedOutputSchema);
    },
  );

  it("injects Parallel when configured for an AI Gateway model", async () => {
    const tools: HarnessToolMap = new Map<string, HarnessToolDefinition>([
      [
        "web_search",
        {
          behavior: {
            availability: [],
            handling: { kind: "provider-tool", provider: "parallel" },
          },
          description: "Web search.",
          inputSchema: jsonSchema({}),
          name: "web_search",
        },
      ],
    ]);

    const result = await buildToolSetWithProviderTools({
      profile: resolveModelProfile("openai/gpt-5.4"),
      describe: describeTool,
      tools,
    });

    expect(getOutputJsonSchema(result.web_search)).toEqual(WEB_SEARCH_PARALLEL_OUTPUT_SCHEMA);
  });

  it("injects Browserbase search with its Gateway schemas and respects availability", async () => {
    const tools: HarnessToolMap = new Map([
      [
        "web_search",
        {
          behavior: {
            availability: [],
            handling: { kind: "provider-tool", provider: "browserbase" },
          },
          description: "Search.",
          inputSchema: jsonSchema({}),
          name: "web_search",
        },
      ],
    ]);
    const result = await buildToolSetWithProviderTools({
      profile: resolveModelProfile("openai/gpt-5.4"),
      describe: describeTool,
      tools,
    });
    const search = result.web_search!;
    expect(search).toMatchObject({ type: "provider", id: "gateway.browserbase_search" });
    expect(search.execute).toBeUndefined();
    expect(search.outputSchema).toBeDefined();
    await expect(
      asSchema(search.outputSchema!).validate?.({ error: "rate_limit", message: "Try again." }),
    ).resolves.toMatchObject({ success: true });
    await expect(
      asSchema(search.outputSchema!).validate?.({
        query: "example",
        requestId: "search-1",
        results: [{ id: "one", title: "Example Domain", url: "https://example.com" }],
      }),
    ).resolves.toMatchObject({ success: true });

    const disabled = await buildToolSetWithProviderTools({
      profile: resolveModelProfile("openai/gpt-5.4"),
      describe: describeTool,
      tools,
      disabledProviderTools: new Set(["web_search"]),
    });
    expect(disabled.web_search).toBeUndefined();

    const direct = await buildToolSetWithProviderTools({
      profile: resolveModelProfile(directModel("openai.chat")),
      describe: describeTool,
      tools,
    });
    expect(direct.web_search).toMatchObject({ id: "openai.web_search" });
  });

  it("injects Tako search with its Gateway schemas", async () => {
    const tools: HarnessToolMap = new Map([
      [
        "web_search",
        {
          behavior: {
            availability: [],
            handling: { kind: "provider-tool", provider: "tako" },
          },
          description: "Search.",
          inputSchema: jsonSchema({}),
          name: "web_search",
        },
      ],
    ]);
    const result = await buildToolSetWithProviderTools({
      profile: resolveModelProfile("openai/gpt-5.4"),
      describe: describeTool,
      tools,
    });
    const search = result.web_search!;
    expect(search).toMatchObject({ type: "provider", id: "gateway.tako_search", args: {} });
    expect(search.execute).toBeUndefined();
    await expect(
      asSchema(search.outputSchema!).validate?.({
        request_id: "search-1",
        cards: [
          {
            title: "Intel Revenue",
            webpage_url: "https://tako.com/card/abc/",
            content: {
              content_format: "csv",
              data: "date,revenue\n2025-12-31,13.7",
              total_rows: 1,
              truncated: false,
            },
          },
        ],
        web_results: [{ title: "Example Domain", url: "https://example.com" }],
      }),
    ).resolves.toMatchObject({ success: true });
  });

  it("omits provider-managed web_search when no provider backend is available", async () => {
    const tools: HarnessToolMap = new Map<string, HarnessToolDefinition>([
      [
        "web_search",
        {
          behavior: {
            availability: [],
            handling: { kind: "provider-tool", provider: "exa" },
          },
          description: "Web search.",
          inputSchema: jsonSchema({}),
          name: "web_search",
        },
      ],
    ]);

    const result = await buildToolSetWithProviderTools({
      profile: resolveModelProfile(directModel("some-provider")),
      describe: describeTool,
      tools,
    });

    expect(result.web_search).toBeUndefined();
  });
});
