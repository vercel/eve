import { MockLanguageModelV3 } from "ai/test";
import { describe, expect, it } from "vitest";

import { compileAgentSpec } from "#compiler/normalize-manifest.js";
import {
  createModelMetadata,
  lookupCatalogModelByProviderModelId,
  lookupCatalogModelBySlug,
  type ModelCatalog,
} from "#internal/model-catalog.js";

function createInMemoryCatalogLoader(catalog: ModelCatalog) {
  return {
    getModelLimits: async (modelId: string) => lookupCatalogModelBySlug(catalog, modelId),
    getByProviderModelId: async (provider: string, providerModelId: string) =>
      lookupCatalogModelByProviderModelId(catalog, provider, providerModelId),
    loadModelMetadata: async () =>
      createModelMetadata({ catalog, fetchedAt: "2026-11-09T00:00:00.000Z" }),
  };
}

describe("agent model catalog diagnostics", () => {
  it("preserves the catalog transport cause when compilation fails", async () => {
    const error = new TypeError("fetch failed", {
      cause: Object.assign(new Error("socket closed"), { code: "ECONNRESET" }),
    });

    await expect(
      compileAgentSpec(
        {
          appRoot: "/virtual/catalog-diagnostic",
          root: { model: "openai/gpt-5.4", name: "catalog-diagnostic" },
        },
        {
          modelCatalog: {
            getModelLimits: async () => {
              throw error;
            },
            getByProviderModelId: async () => null,
            loadModelMetadata: async () => createModelMetadata(null),
          },
        },
      ),
    ).rejects.toMatchObject({
      message:
        'Failed to load AI Gateway model metadata for the primary compaction trigger model "openai/gpt-5.4". fetch failed',
      cause: error,
    });
  });

  it("resolves compaction context windows for Claude on Vertex without modelContextWindowTokens", async () => {
    const catalog: ModelCatalog = {
      models: [
        {
          slug: "anthropic/claude-opus-5",
          providers: [
            {
              provider: "vertex",
              providerModelId: "claude-opus-5",
              contextWindowTokens: 1_000_000,
            },
          ],
        },
      ],
      providerAliases: {},
    };
    const vertexClaude = new MockLanguageModelV3({
      provider: "googleVertex.anthropic.messages",
      modelId: "claude-opus-5",
    });

    const { manifest: compiled } = await compileAgentSpec(
      {
        appRoot: "/virtual/vertex-claude",
        root: { model: vertexClaude, name: "vertex-claude" },
      },
      { modelCatalog: createInMemoryCatalogLoader(catalog) },
    );

    expect(compiled.config.model).toMatchObject({
      contextWindowTokens: 1_000_000,
      id: "anthropic/claude-opus-5",
      routing: { kind: "external", provider: "googleVertex" },
    });

    const { manifest: withOverride } = await compileAgentSpec(
      {
        appRoot: "/virtual/vertex-claude-override",
        root: {
          model: vertexClaude,
          modelContextWindowTokens: 500_000,
          name: "vertex-claude-override",
        },
      },
      { modelCatalog: createInMemoryCatalogLoader(catalog) },
    );

    expect(withOverride.config.model).toMatchObject({
      contextWindowTokens: 500_000,
      id: "googleVertex/claude-opus-5",
      routing: { kind: "external", provider: "googleVertex" },
    });
  });
});
