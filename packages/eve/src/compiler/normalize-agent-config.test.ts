import { MockLanguageModelV3 } from "ai/test";
import { describe, expect, it } from "vitest";

import { compileAgentManifest } from "#compiler/normalize-manifest.js";
import {
  createAgentSourceRegistry,
  defineProgrammaticAgentSource,
} from "#compiler/source-graph.js";
import { createAgentSourceManifest } from "#discover/manifest.js";
import {
  createModelMetadata,
  lookupCatalogModelByProviderModelId,
  lookupCatalogModelBySlug,
  type ModelCatalog,
} from "#internal/model-catalog.js";
import { defineAgent } from "#public/definitions/agent.js";

function createTestManifest(agentId: string) {
  return createAgentSourceManifest({
    agentId,
    agentRoot: `/virtual/${agentId}/agent`,
    appRoot: `/virtual/${agentId}`,
  });
}

function createTestRegistry(agentId: string, definition: unknown) {
  return createAgentSourceRegistry([
    {
      applyTo: "root",
      source: defineProgrammaticAgentSource({
        id: `test:${agentId}`,
        revision: "v1",
        modules: [
          {
            logicalPath: "agent.ts",
            loadNamespace: async () => ({ default: definition }),
          },
        ],
      }),
    },
  ]);
}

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
    const manifest = createTestManifest("catalog-diagnostic");
    const registry = createTestRegistry(
      "catalog-diagnostic",
      defineAgent({ model: "openai/gpt-5.4" }),
    );

    await expect(
      compileAgentManifest(manifest, {
        sourceRegistries: [registry],
        modelCatalog: {
          getModelLimits: async () => {
            throw error;
          },
          getByProviderModelId: async () => null,
          loadModelMetadata: async () => createModelMetadata(null),
        },
      }),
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

    const compiled = await compileAgentManifest(createTestManifest("vertex-claude"), {
      sourceRegistries: [createTestRegistry("vertex-claude", defineAgent({ model: vertexClaude }))],
      modelCatalog: createInMemoryCatalogLoader(catalog),
    });

    expect(compiled.config.model).toMatchObject({
      contextWindowTokens: 1_000_000,
      id: "anthropic/claude-opus-5",
      routing: { kind: "external", provider: "googleVertex" },
    });

    const withOverride = await compileAgentManifest(createTestManifest("vertex-claude-override"), {
      sourceRegistries: [
        createTestRegistry(
          "vertex-claude-override",
          defineAgent({ model: vertexClaude, modelContextWindowTokens: 500_000 }),
        ),
      ],
      modelCatalog: createInMemoryCatalogLoader(catalog),
    });

    expect(withOverride.config.model).toMatchObject({
      contextWindowTokens: 500_000,
      id: "googleVertex/claude-opus-5",
      routing: { kind: "external", provider: "googleVertex" },
    });
  });
});
