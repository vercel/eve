import { describe, expect, it } from "vitest";

import {
  createModelMetadata,
  findCatalogModelBySlug,
  lookupCatalogModelByProviderModelId,
  lookupCatalogModelBySlug,
  normalizeCatalogModelId,
  type CatalogModel,
  type ModelCatalog,
} from "#internal/model-catalog.js";

describe("max output tokens", () => {
  const catalog = {
    models: [
      {
        slug: "anthropic/claude-sonnet-4.5",
        providers: [
          {
            contextWindowTokens: 1_000_000,
            maxOutputTokens: 64_000,
            provider: "anthropic",
            providerModelId: "claude-sonnet-4-5",
          },
        ],
      },
      {
        slug: "moonshotai/kimi-k2",
        providers: [
          {
            contextWindowTokens: 131_072,
            maxOutputTokens: 0,
            provider: "moonshotai",
            providerModelId: "kimi-k2",
          },
        ],
      },
    ],
    providerAliases: {},
  };

  it("carries the catalog's max output into the build snapshot, and drops a missing one", () => {
    const metadata = createModelMetadata({ catalog, fetchedAt: "2026-01-01T00:00:00.000Z" });
    expect(metadata.models.map((model) => model.providers[0])).toEqual([
      {
        contextWindowTokens: 1_000_000,
        maxOutputTokens: 64_000,
        provider: "anthropic",
        providerModelId: "claude-sonnet-4-5",
      },
      { contextWindowTokens: 131_072, provider: "moonshotai", providerModelId: "kimi-k2" },
    ]);
    expect(lookupCatalogModelBySlug(metadata, "anthropic/claude-sonnet-4.5")).toEqual({
      contextWindowTokens: 1_000_000,
      maxOutputTokens: 64_000,
      slug: "anthropic/claude-sonnet-4.5",
    });
    expect(
      lookupCatalogModelByProviderModelId(metadata, "anthropic.messages", "claude-sonnet-4-5"),
    ).toMatchObject({ maxOutputTokens: 64_000 });
    expect(lookupCatalogModelBySlug(metadata, "moonshotai/kimi-k2")).toEqual({
      contextWindowTokens: 131_072,
      slug: "moonshotai/kimi-k2",
    });
  });
});

const MODELS: CatalogModel[] = [
  {
    slug: "anthropic/claude-opus-4.7",
    providers: [
      { provider: "anthropic", providerModelId: "claude-opus-4-7", contextWindowTokens: 200_000 },
      {
        provider: "bedrock",
        providerModelId: "anthropic.claude-opus-4-7-v1",
        contextWindowTokens: 200_000,
      },
    ],
  },
  {
    slug: "anthropic/claude-opus-5",
    providers: [
      { provider: "anthropic", providerModelId: "claude-opus-5", contextWindowTokens: 1_000_000 },
      { provider: "vertex", providerModelId: "claude-opus-5", contextWindowTokens: 1_000_000 },
    ],
  },
  {
    slug: "google/gemini-2.5-flash",
    providers: [
      { provider: "vertex", providerModelId: "gemini-2.5-flash", contextWindowTokens: 1_048_576 },
    ],
  },
  {
    slug: "arcee-ai/trinity-large-thinking",
    providers: [
      {
        provider: "arcee-ai",
        providerModelId: "trinity-large-thinking",
        contextWindowTokens: 262_100,
      },
    ],
  },
  {
    slug: "moonshotai/kimi-k2",
    providers: [
      { provider: "moonshotai", providerModelId: "kimi-k2", contextWindowTokens: 131_072 },
    ],
  },
  {
    slug: "moonshotai/kimi-k2-thinking",
    providers: [
      { provider: "moonshotai", providerModelId: "kimi-k2-thinking", contextWindowTokens: 216_144 },
    ],
  },
];

const CATALOG: ModelCatalog = {
  models: MODELS,
  providerAliases: {},
};

describe("normalizeCatalogModelId", () => {
  it("strips a trailing -thinking suffix", () => {
    expect(normalizeCatalogModelId("anthropic/claude-opus-4.7-thinking")).toBe(
      "anthropic/claude-opus-4.7",
    );
  });

  it("leaves other ids untouched", () => {
    expect(normalizeCatalogModelId("openai/gpt-5.4")).toBe("openai/gpt-5.4");
    expect(normalizeCatalogModelId("openai/gpt-5.1-thinking-fast")).toBe(
      "openai/gpt-5.1-thinking-fast",
    );
  });
});

describe("findCatalogModelBySlug", () => {
  it("matches an exact slug", () => {
    expect(findCatalogModelBySlug(MODELS, "anthropic/claude-opus-4.7")?.slug).toBe(
      "anthropic/claude-opus-4.7",
    );
  });

  it("falls back to the base model for a gateway -thinking variant", () => {
    expect(findCatalogModelBySlug(MODELS, "anthropic/claude-opus-4.7-thinking")?.slug).toBe(
      "anthropic/claude-opus-4.7",
    );
  });

  it("resolves a model whose canonical slug ends in -thinking", () => {
    expect(findCatalogModelBySlug(MODELS, "arcee-ai/trinity-large-thinking")?.slug).toBe(
      "arcee-ai/trinity-large-thinking",
    );
  });

  it("prefers the exact -thinking slug over its base model", () => {
    expect(findCatalogModelBySlug(MODELS, "moonshotai/kimi-k2-thinking")?.slug).toBe(
      "moonshotai/kimi-k2-thinking",
    );
  });

  it("returns undefined for an unknown slug", () => {
    expect(findCatalogModelBySlug(MODELS, "unknown/model")).toBeUndefined();
  });
});

describe("lookupCatalogModelByProviderModelId", () => {
  it.each([
    [
      "googleVertex.anthropic.messages",
      "claude-opus-5",
      { contextWindowTokens: 1_000_000, slug: "anthropic/claude-opus-5" },
    ],
    [
      "google.vertex.chat",
      "gemini-2.5-flash",
      { contextWindowTokens: 1_048_576, slug: "google/gemini-2.5-flash" },
    ],
    [
      "amazon-bedrock",
      "anthropic.claude-opus-4-7-v1",
      { contextWindowTokens: 200_000, slug: "anthropic/claude-opus-4.7" },
    ],
  ])(
    "maps AI SDK provider %s (%s) without catalog providerAliases",
    (provider, modelId, expected) => {
      expect(lookupCatalogModelByProviderModelId(CATALOG, provider, modelId)).toEqual(expected);
    },
  );

  it("falls back to the base provider when a google.vertex model is listed under google", () => {
    const googleOnlyCatalog: ModelCatalog = {
      models: [
        {
          slug: "google/gemini-2.5-flash",
          providers: [
            {
              provider: "google",
              providerModelId: "gemini-2.5-flash",
              contextWindowTokens: 1_048_576,
            },
          ],
        },
      ],
      providerAliases: {},
    };

    expect(
      lookupCatalogModelByProviderModelId(
        googleOnlyCatalog,
        "google.vertex.chat",
        "gemini-2.5-flash",
      ),
    ).toEqual({
      contextWindowTokens: 1_048_576,
      slug: "google/gemini-2.5-flash",
    });
  });

  it.each([
    ["googleVertex", "googleVertex.anthropic.messages"],
    ["google.vertex", "google.vertex.chat"],
  ])(
    "prefers catalog providerAliases (%s) over built-in provider aliases",
    (aliasKey, provider) => {
      const overriddenCatalog: ModelCatalog = {
        models: [
          {
            slug: "anthropic/claude-opus-5",
            providers: [
              {
                provider: "vertex",
                providerModelId: "claude-opus-5",
                contextWindowTokens: 1_000_000,
              },
              {
                provider: "vertex-override",
                providerModelId: "claude-opus-5",
                contextWindowTokens: 500_000,
              },
            ],
          },
        ],
        providerAliases: { [aliasKey]: "vertex-override" },
      };

      expect(
        lookupCatalogModelByProviderModelId(overriddenCatalog, provider, "claude-opus-5"),
      ).toEqual({
        contextWindowTokens: 500_000,
        slug: "anthropic/claude-opus-5",
      });
    },
  );
});
