import "#runtime/register-eve-host.js";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { anthropic } from "@ai-sdk/anthropic";
import { google } from "@ai-sdk/google";
import { openai } from "@ai-sdk/openai";
import { MockLanguageModelV4 } from "ai/test";

import { resolveModelProfile } from "#execution/model-port/model-profile.js";
import {
  resolveFrameworkToolFromUpstreamType,
  type WebSearchSelection,
} from "#shared/web-search.js";
import {
  WEB_SEARCH_ANTHROPIC_OUTPUT_SCHEMA,
  WEB_SEARCH_EXA_OUTPUT_SCHEMA,
  WEB_SEARCH_GOOGLE_OUTPUT_SCHEMA,
  WEB_SEARCH_OPENAI_OUTPUT_SCHEMA,
  WEB_SEARCH_PARALLEL_OUTPUT_SCHEMA,
} from "#execution/model-port/provider-tool-schemas.js";
import {
  resolveWebSearchBackend,
  resolveWebSearchOutputSchema,
  resolveWebSearchProviderTool,
} from "#execution/model-port/provider-tools.js";

const { gatewayExaSearch, gatewayParallelSearch } = vi.hoisted(() => ({
  gatewayExaSearch: vi.fn(() => ({ providerTool: "gateway.exaSearch" })),
  gatewayParallelSearch: vi.fn(() => ({ providerTool: "gateway.parallelSearch" })),
}));

vi.mock("ai", async () => {
  const actual = await vi.importActual<typeof import("ai")>("ai");
  return {
    ...actual,
    gateway: {
      tools: {
        exaSearch: gatewayExaSearch,
        parallelSearch: gatewayParallelSearch,
      },
    },
  };
});

function getOutputJsonSchema(tool: unknown): unknown {
  return (tool as { outputSchema: { jsonSchema: unknown } }).outputSchema.jsonSchema;
}

async function resolveInputJsonSchema(tool: unknown): Promise<unknown> {
  const schema = (tool as { inputSchema: unknown }).inputSchema;
  const resolved = typeof schema === "function" ? await schema() : schema;
  return (resolved as { jsonSchema?: unknown })?.jsonSchema ?? resolved;
}

describe("resolveWebSearchBackend", () => {
  beforeEach(() => {
    gatewayExaSearch.mockClear();
    gatewayParallelSearch.mockClear();
  });

  it.each<[string, WebSearchSelection | undefined, string | null]>([
    ["openai/gpt-5.4", undefined, "parallel"],
    ["openai/gpt-5.4", { provider: "exa" }, "exa"],
    ["anthropic/claude-opus-4.6", undefined, "parallel"],
    ["openai/gpt-5.4", { provider: "native" }, "openai"],
    ["anthropic/claude-opus-4.6", { provider: "native" }, "anthropic"],
    ["google/gemini-3-flash", { provider: "native" }, "google"],
    ["google/gemini-2.5-flash", { provider: "native" }, null],
    ["xai/grok-4", { provider: "native" }, null],
    ["xai/grok-4", { fallback: "parallel", provider: "native" }, "parallel"],
  ])("uses Gateway search for Gateway model %s with %o", (model, selection, expected) => {
    expect(resolveWebSearchBackend(resolveModelProfile(model), selection)).toBe(expected);
  });

  it.each([
    ["openai.responses", "openai"],
    ["anthropic.messages", "anthropic"],
    ["google.generative-ai", "google"],
    ["google.generative-ai", null, "gemini-2.5-pro"],
    ["openrouter.chat", null],
    ["some-provider", null],
  ] as const)(
    "uses native search for direct provider %s when it has one",
    (provider, expected, modelId?: string) => {
      const model = new MockLanguageModelV4({ modelId, provider });
      expect(resolveWebSearchBackend(resolveModelProfile(model))).toBe(expected);
    },
  );

  it.each([
    ["anthropic", () => anthropic.tools.webSearch_20250305(), WEB_SEARCH_ANTHROPIC_OUTPUT_SCHEMA],
    ["openai", () => openai.tools.webSearch({}), WEB_SEARCH_OPENAI_OUTPUT_SCHEMA],
    ["google", () => google.tools.googleSearch({}), WEB_SEARCH_GOOGLE_OUTPUT_SCHEMA],
  ] as const)(
    "matches %s web search provider tool descriptor against its upstream SDK",
    async (backend, buildUpstream, expectedOutputSchema) => {
      const tool = await resolveWebSearchProviderTool(backend);
      const upstream = buildUpstream();

      expect(tool).toMatchObject({
        type: upstream.type,
        isProviderExecuted: upstream.isProviderExecuted,
        id: upstream.id,
        args: upstream.args,
        supportsDeferredResults: upstream.supportsDeferredResults,
      });
      expect(await resolveInputJsonSchema(tool)).toEqual(await resolveInputJsonSchema(upstream));
      expect(getOutputJsonSchema(tool)).toEqual(expectedOutputSchema);
    },
  );

  it("uses gateway exaSearch with defaults when no Exa options are set", async () => {
    const tool = await resolveWebSearchProviderTool("exa");

    expect(gatewayExaSearch).toHaveBeenCalledWith({
      contents: { highlights: { maxCharacters: 1_000 } },
      numResults: 10,
    });
    expect(tool).toMatchObject({ providerTool: "gateway.exaSearch" });
    expect(getOutputJsonSchema(tool)).toEqual(WEB_SEARCH_EXA_OUTPUT_SCHEMA);
  });

  it("forwards Exa options to gateway exaSearch while preserving unset defaults", async () => {
    await resolveWebSearchProviderTool("exa", {
      provider: "exa",
      providerOptions: { exa: { contents: { highlights: { maxCharacters: 200 } } } },
    });

    expect(gatewayExaSearch).toHaveBeenLastCalledWith({
      contents: { highlights: { maxCharacters: 200 } },
      numResults: 10,
    });

    await resolveWebSearchProviderTool("exa", {
      provider: "exa",
      providerOptions: {
        exa: {
          category: "news",
          contents: {
            extras: { imageLinks: 2, links: 3 },
            livecrawlTimeout: 5_000,
            maxAgeHours: 24,
            subpages: 1,
            subpageTarget: ["docs"],
            text: { includeSections: ["body"], maxCharacters: 4_000, verbosity: "compact" },
          },
          includeDomains: ["reuters.com"],
          numResults: 5,
          type: "fast",
          userLocation: "US",
        },
      },
    });

    expect(gatewayExaSearch).toHaveBeenLastCalledWith({
      category: "news",
      contents: {
        extras: { imageLinks: 2, links: 3 },
        livecrawlTimeout: 5_000,
        maxAgeHours: 24,
        subpages: 1,
        subpageTarget: ["docs"],
        text: { includeSections: ["body"], maxCharacters: 4_000, verbosity: "compact" },
      },
      includeDomains: ["reuters.com"],
      numResults: 5,
      type: "fast",
      userLocation: "US",
    });

    await resolveWebSearchProviderTool("exa", {
      fallback: "exa",
      provider: "native",
      providerOptions: { exa: { numResults: 3 } },
    });

    expect(gatewayExaSearch).toHaveBeenLastCalledWith({
      contents: { highlights: { maxCharacters: 1_000 } },
      numResults: 3,
    });
  });

  it("uses gateway parallelSearch for the Parallel backend", async () => {
    const tool = await resolveWebSearchProviderTool("parallel");

    expect(gatewayParallelSearch).toHaveBeenCalledTimes(1);
    expect(tool).toMatchObject({ providerTool: "gateway.parallelSearch" });
    expect(getOutputJsonSchema(tool)).toEqual(WEB_SEARCH_PARALLEL_OUTPUT_SCHEMA);
  });

  it("resolves output schemas per selected backend", () => {
    expect(resolveWebSearchOutputSchema("anthropic")).toBe(WEB_SEARCH_ANTHROPIC_OUTPUT_SCHEMA);
    expect(resolveWebSearchOutputSchema("exa")).toBe(WEB_SEARCH_EXA_OUTPUT_SCHEMA);
    expect(resolveWebSearchOutputSchema("google")).toBe(WEB_SEARCH_GOOGLE_OUTPUT_SCHEMA);
    expect(resolveWebSearchOutputSchema("openai")).toBe(WEB_SEARCH_OPENAI_OUTPUT_SCHEMA);
    expect(resolveWebSearchOutputSchema("parallel")).toBe(WEB_SEARCH_PARALLEL_OUTPUT_SCHEMA);
  });
});

describe("resolveFrameworkToolFromUpstreamType", () => {
  it("maps the Anthropic web_search_20250305 type back to web_search", () => {
    expect(resolveFrameworkToolFromUpstreamType("web_search_20250305")).toBe("web_search");
  });

  it("maps OpenAI web search's tool type and include value back to web_search", () => {
    expect(resolveFrameworkToolFromUpstreamType("web_search")).toBe("web_search");
    expect(resolveFrameworkToolFromUpstreamType("web_search_call.action.sources")).toBe(
      "web_search",
    );
  });

  it("returns null for unknown upstream tool types", () => {
    expect(resolveFrameworkToolFromUpstreamType("computer_20251022")).toBeNull();
    expect(resolveFrameworkToolFromUpstreamType("some.future.tool")).toBeNull();
  });
});
