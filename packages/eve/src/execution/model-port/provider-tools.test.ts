import "#runtime/register-eve-host.js";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { anthropic } from "@ai-sdk/anthropic";
import { google } from "@ai-sdk/google";
import { openai } from "@ai-sdk/openai";
import { asSchema } from "ai";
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
    ["anthropic", anthropic.tools.webSearch_20250305(), WEB_SEARCH_ANTHROPIC_OUTPUT_SCHEMA],
    ["openai", openai.tools.webSearch({}), WEB_SEARCH_OPENAI_OUTPUT_SCHEMA],
    ["google", google.tools.googleSearch({}), WEB_SEARCH_GOOGLE_OUTPUT_SCHEMA],
  ] as const)(
    "matches the %s SDK search tool except for eve's output schema",
    async (backend, sdk, output) => {
      const tool = await resolveWebSearchProviderTool(backend);
      const input = asSchema(tool.inputSchema);
      const expected = asSchema(sdk.inputSchema as typeof tool.inputSchema);
      expect(tool).toEqual({
        ...sdk,
        inputSchema: expect.anything(),
        outputSchema: expect.anything(),
      });
      expect(input.jsonSchema).toEqual(expected.jsonSchema);
      expect(getOutputJsonSchema(tool)).toEqual(output);

      const withExtra = { query: "weather", extra: true };
      expect(await input.validate?.(withExtra)).toEqual(await expected.validate?.(withExtra));
      const invalid = backend === "anthropic" ? {} : null;
      expect(await input.validate?.(invalid)).toMatchObject({ success: false });
    },
  );

  it("uses gateway exaSearch for the Exa backend", async () => {
    const tool = await resolveWebSearchProviderTool("exa");

    expect(gatewayExaSearch).toHaveBeenCalledWith({
      contents: { highlights: { maxCharacters: 1_000 } },
      numResults: 10,
    });
    expect(tool).toMatchObject({ providerTool: "gateway.exaSearch" });
    expect(getOutputJsonSchema(tool)).toEqual(WEB_SEARCH_EXA_OUTPUT_SCHEMA);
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
