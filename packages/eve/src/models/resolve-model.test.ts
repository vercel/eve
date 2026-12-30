import type { LanguageModel } from "ai";
import { afterEach, describe, expect, it, vi } from "vitest";

import { ROOT_COMPILED_AGENT_NODE_ID } from "#shared/agent-node-id.js";
import { readAgentToolModels } from "#tools/agent-models.js";
import { defineDynamic, dynamicEvaluate } from "#dynamic/definition.js";
import { createModelMetadata, type ModelMetadata } from "#internal/model-catalog.js";
import { markMockModel } from "#internal/mock-model-identity.js";
import { agent } from "#public/tools/agent.js";
import { BOOTSTRAP_RUNTIME_MODEL_ID } from "#models/bootstrap.js";
import { resolveBootstrapRuntimeModel } from "#models/bootstrap-model.js";
import { createMockAuthoredRuntimeModel } from "#models/mock-model/mock-model-adapter.js";
import {
  InvalidRuntimeModelSelectionError,
  loadDynamicRuntimeModelDefinition,
  registerLiveRuntimeModel,
  resolveRuntimeModelReference,
  resolveRuntimeModelSelection,
} from "#models/resolve-model.js";
import { TEST_DEFAULT_MODEL_ID } from "#testing/app-harness.js";

const DYNAMIC_MODEL_SOURCE = {
  logicalPath: "agent.ts",
  sourceId: "agent-config",
  sourceKind: "module" as const,
};

const BUILD_METADATA = createModelMetadata({
  catalog: {
    models: [
      {
        slug: "openai/gpt-5.5",
        providers: [
          { contextWindowTokens: 256_000, provider: "openai", providerModelId: "gpt-5.5" },
        ],
      },
      {
        slug: "anthropic/claude-opus-5",
        providers: [
          {
            contextWindowTokens: 200_000,
            maxOutputTokens: 64_000,
            provider: "anthropic",
            providerModelId: "claude-opus-5",
          },
        ],
      },
    ],
    providerAliases: {},
  },
  fetchedAt: "2026-10-27T00:00:00.000Z",
});

describe("dynamic runtime model resolution", () => {
  it.each(["gateway", "provider"])("retains reasoning for a %s selection", async (kind) => {
    const model =
      kind === "gateway" ? "openai/gpt-5.5" : createLanguageModel("openai.responses", "gpt-5.5");
    const result = await resolveRuntimeModelSelection({
      selection: { model, reasoning: "low", modelContextWindowTokens: 128_000 },
      durability: kind === "gateway" ? "durable" : "live",
      modelMetadata: metadataSource(),
    });
    expect(result.reference.reasoning).toBe("low");
    if (kind === "provider") expect(result.model).toBe(model);
  });

  it("rejects invalid reasoning before reading model metadata", async () => {
    const modelMetadata = metadataSource();
    await expect(
      resolveRuntimeModelSelection({
        modelMetadata,
        selection: { model: "openai/gpt-5.5", reasoning: "maximum" } as never,
        durability: "live",
      }),
    ).rejects.toBeInstanceOf(InvalidRuntimeModelSelectionError);
    expect(modelMetadata).not.toHaveBeenCalled();
  });

  it("keeps model metadata load failures retryable", async () => {
    const failure = new Error("model-metadata.json could not be read.");

    await expect(
      resolveRuntimeModelSelection({
        modelMetadata: vi.fn(async () => Promise.reject(failure)),
        selection: "openai/gpt-5.5",
        durability: "durable",
      }),
    ).rejects.toBe(failure);
  });

  it("carries prompt cache options on a direct provider selection", async () => {
    const result = await resolveRuntimeModelSelection({
      selection: {
        model: createLanguageModel("amazon-bedrock", "application-inference-profile/abc"),
        modelContextWindowTokens: 200_000,
        modelOptions: { promptCache: { anthropic: { ttl: "1h" } } },
      },
      durability: "live",
      modelMetadata: metadataSource(),
    });

    expect(result.reference.promptCache).toEqual({ anthropic: { ttl: "1h" } });
  });

  it("rejects prompt cache options on a non-Anthropic AI Gateway selection", async () => {
    const modelMetadata = metadataSource();
    await expect(
      resolveRuntimeModelSelection({
        modelMetadata,
        selection: {
          model: "openai/gpt-5.5",
          modelOptions: { promptCache: { anthropic: {} } },
        },
        durability: "durable",
      }),
    ).rejects.toThrow('modelOptions.promptCache for "openai/gpt-5.5"');
    expect(modelMetadata).not.toHaveBeenCalled();
  });

  it("carries experimentalCacheAwareWaits on a non-Anthropic AI Gateway selection", async () => {
    const result = await resolveRuntimeModelSelection({
      selection: {
        model: "google/gemini-4-neon",
        modelContextWindowTokens: 200_000,
        modelOptions: { experimentalCacheAwareWaits: true },
      },
      durability: "durable",
      modelMetadata: metadataSource(),
    });
    expect(result.reference.experimentalCacheAwareWaits).toBe(true);
  });

  it("rejects a non-boolean experimentalCacheAwareWaits in a dynamic selection", async () => {
    await expect(
      resolveRuntimeModelSelection({
        selection: {
          model: "google/gemini-4-neon",
          modelContextWindowTokens: 200_000,
          modelOptions: { experimentalCacheAwareWaits: "true" as never },
        },
        durability: "durable",
        modelMetadata: metadataSource(),
      }),
    ).rejects.toThrow('"modelOptions.experimentalCacheAwareWaits" must be a boolean');
  });

  it("carries prompt cache options on an Anthropic AI Gateway selection", async () => {
    const result = await resolveRuntimeModelSelection({
      selection: {
        model: "anthropic/claude-opus-5",
        modelContextWindowTokens: 200_000,
        modelOptions: { promptCache: { anthropic: { ttl: "1h" } } },
      },
      durability: "durable",
      modelMetadata: metadataSource(),
    });
    expect(result.reference.promptCache).toEqual({ anthropic: { ttl: "1h" } });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it("keeps the bootstrap sentinel separate from the default authored runtime model and switches mock vs provider path by NODE_ENV", async () => {
    expect(BOOTSTRAP_RUNTIME_MODEL_ID).not.toBe(TEST_DEFAULT_MODEL_ID);
    expect(resolveBootstrapRuntimeModel({ id: TEST_DEFAULT_MODEL_ID })).toBeNull();

    const reference = { id: TEST_DEFAULT_MODEL_ID } as const;
    vi.stubEnv("NODE_ENV", "test");
    expect(await resolveRuntimeModelReference(reference)).toBe(
      createMockAuthoredRuntimeModel(reference),
    );

    vi.stubEnv("NODE_ENV", "development");
    expect(await resolveRuntimeModelReference(reference)).not.toBe(
      createMockAuthoredRuntimeModel(reference),
    );
  });

  it("does not resolve a source-free eve mock model without the test seam", async () => {
    vi.stubEnv("NODE_ENV", "production");

    const model = await resolveRuntimeModelReference({ id: "eve-mock/dynamic-subagent" });

    expect(model).toBe("eve-mock/dynamic-subagent");
  });

  it("refuses a defineModel reference without its definition, so the project's credential never runs it", async () => {
    vi.stubEnv("NODE_ENV", "production");

    await expect(
      resolveRuntimeModelReference({ credentialed: true, id: "anthropic/claude-sonnet-5" }),
    ).rejects.toThrow('the "anthropic/claude-sonnet-5" model needs it');
  });

  it("leaves a model id to a custom AI SDK default provider under eve dev", async () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("EVE_DEV", "1");
    vi.stubEnv("EVE_DEV_CONTROL_URL", "http://127.0.0.1:1");
    vi.stubEnv("EVE_DEV_WORKFLOW_TRANSPORT_SECRET", "secret");
    vi.stubEnv("EVE_MODEL_CONNECTION", undefined);
    vi.stubGlobal("AI_SDK_DEFAULT_PROVIDER", { languageModel: vi.fn() });

    const model = await resolveRuntimeModelReference({ id: "openai/gpt-5.6-luna" });

    expect(model).toBe("openai/gpt-5.6-luna");
  });

  it("resolves a source-free eve mock model through the explicit test seam", async () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("EVE_MOCK_AUTHORED_MODELS", "1");

    const model = await resolveRuntimeModelReference({ id: "eve-mock/dynamic-subagent" });

    expect(model).toMatchObject({
      modelId: "eve-mock/dynamic-subagent",
      provider: "eve-runtime-mock",
    });
  });

  it("mocks a live provider instance model under the mock seam", async () => {
    const live = createLanguageModel("openai.responses", "gpt-5.4") as Exclude<
      LanguageModel,
      string
    >;
    const reference = { id: "openai/gpt-5.4", liveModelId: registerLiveRuntimeModel(live) };

    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("EVE_MOCK_AUTHORED_MODELS", "1");
    expect(await resolveRuntimeModelReference(reference)).toMatchObject({
      modelId: "openai/gpt-5.4",
      provider: "eve-runtime-mock",
    });

    vi.stubEnv("EVE_MOCK_AUTHORED_MODELS", "");
    expect(await resolveRuntimeModelReference(reference)).toMatchObject({
      modelId: "gpt-5.4",
      provider: "openai.responses",
    });
  });

  it("keeps a live model the test marked as its own mock", async () => {
    const live = markMockModel(
      createLanguageModel("openai.responses", "gpt-5.4") as Exclude<LanguageModel, string>,
    );
    vi.stubEnv("EVE_MOCK_AUTHORED_MODELS", "1");

    expect(
      await resolveRuntimeModelReference({
        id: "openai/gpt-5.4",
        liveModelId: registerLiveRuntimeModel(live),
      }),
    ).toMatchObject({ modelId: "gpt-5.4", provider: "openai.responses" });
  });

  it("loads resolver-only definitions and normalizes explicit metadata", async () => {
    const dynamicModel = defineDynamic((ctx) => ({
      model: ctx.channel.kind === "channel:slack" ? "openai/gpt-5.5-mini" : "openai/gpt-5.5",
      modelContextWindowTokens: 128_000,
      modelOptions: {
        providerOptions: { gateway: { order: ["openai"] } },
      },
    }));

    const definition = await loadDynamicRuntimeModelDefinition({
      dynamicModel: { ...DYNAMIC_MODEL_SOURCE, definition: dynamicModel as never },
      scope: { nodeId: undefined },
    });
    const result = await dynamicEvaluate(definition)({
      channel: { kind: "channel:slack", metadata: {} },
    } as never);
    const modelMetadata = metadataSource();

    const resolved = await resolveRuntimeModelSelection({
      durability: "live",
      modelMetadata,
      selection: result as never,
    });

    expect(resolved).toEqual({
      reference: {
        contextWindowTokens: 128_000,
        id: "openai/gpt-5.5-mini",
        providerOptions: { gateway: { order: ["openai"] } },
      },
    });
    expect(modelMetadata).not.toHaveBeenCalled();
  });

  it.each([
    { selection: "openai/gpt-5.5", id: "openai/gpt-5.5" },
    { selection: "openai/gpt-5.5-thinking", id: "openai/gpt-5.5-thinking" },
  ])("resolves an omitted context window for $selection from the build", async (input) => {
    const resolved = await resolveRuntimeModelSelection({
      durability: "durable",
      modelMetadata: metadataSource(),
      selection: input.selection,
    });

    expect(resolved.reference).toMatchObject({ contextWindowTokens: 256_000, id: input.id });
  });

  it.each([undefined, 128_000])(
    "names a gateway() model by its Gateway id (window %s)",
    async (modelContextWindowTokens) => {
      const resolved = await resolveRuntimeModelSelection({
        durability: "live",
        modelMetadata: metadataSource(),
        selection: {
          model: createLanguageModel("gateway", "openai/gpt-5.5"),
          modelContextWindowTokens,
        },
      });

      expect(resolved.reference).toMatchObject({
        contextWindowTokens: modelContextWindowTokens ?? 256_000,
        id: "openai/gpt-5.5",
      });
    },
  );

  it("names a direct provider model by its Gateway slug, as the compiler does", async () => {
    const model = createLanguageModel("anthropic.messages", "claude-opus-5");

    const resolved = await resolveRuntimeModelSelection({
      durability: "live",
      modelMetadata: metadataSource(),
      selection: model,
    });

    expect(resolved).toMatchObject({
      model,
      reference: {
        contextWindowTokens: 200_000,
        id: "anthropic/claude-opus-5",
        maxOutputTokens: 64_000,
      },
    });
  });

  it("carries the catalog's max output on a Gateway id, and none for a model it doesn't list", async () => {
    const resolved = await resolveRuntimeModelSelection({
      durability: "durable",
      modelMetadata: metadataSource(),
      selection: "anthropic/claude-opus-5",
    });
    expect(resolved.reference).toMatchObject({
      contextWindowTokens: 200_000,
      maxOutputTokens: 64_000,
    });

    const unlisted = await resolveRuntimeModelSelection({
      durability: "durable",
      modelMetadata: metadataSource(),
      selection: "openai/gpt-5.5",
    });
    expect(unlisted.reference.maxOutputTokens).toBeUndefined();
  });

  it("rejects missing, malformed, and unknown selections", async () => {
    const modelMetadata = metadataSource();

    await expect(
      resolveRuntimeModelSelection({ durability: "live", modelMetadata, selection: null as never }),
    ).rejects.toThrow(/returned no model/);
    await expect(
      resolveRuntimeModelSelection({
        durability: "live",
        modelMetadata,
        selection: {
          contextWindowTokens: 128_000,
          model: "openai/gpt-5.5-mini",
        } as never,
      }),
    ).rejects.toThrow(/returned "contextWindowTokens", which can't vary per session/);
    await expect(
      resolveRuntimeModelSelection({
        durability: "live",
        modelMetadata,
        selection: { build: {}, defaultTools: false, model: "openai/gpt-5.5-mini" } as never,
      }),
    ).rejects.toThrow(/returned "build", "defaultTools".*declare them on defineAgent\(\) instead/);
    await expect(
      resolveRuntimeModelSelection({
        durability: "live",
        modelMetadata,
        selection: "custom/unknown",
      }),
    ).rejects.toThrow(
      'Cannot select model "custom/unknown" because the AI Gateway model catalog this build read at 2026-10-27T00:00:00.000Z has no context window for it. Return modelContextWindowTokens',
    );
  });

  it("explains a build that couldn't read the catalog", async () => {
    await expect(
      resolveRuntimeModelSelection({
        durability: "durable",
        modelMetadata: metadataSource(createModelMetadata(null)),
        selection: "openai/gpt-5.5",
      }),
    ).rejects.toThrow(
      "this build couldn't read the AI Gateway model catalog, so it has no context window for the model",
    );
  });

  it("rejects durable provider objects before reading model metadata", async () => {
    const modelMetadata = metadataSource();

    await expect(
      resolveRuntimeModelSelection({
        durability: "durable",
        modelMetadata,
        selection: createLanguageModel("openai.responses", "gpt-5.5"),
      }),
    ).rejects.toThrow(/durable model selections must be serializable/);

    expect(modelMetadata).not.toHaveBeenCalled();
  });
});

describe("agent({ models }) option references", () => {
  const TOOL_SOURCE = {
    logicalPath: "tools/agent.ts",
    sourceId: DYNAMIC_MODEL_SOURCE.sourceId,
    sourceKind: "module" as const,
  };
  const haiku = createLanguageModel("anthropic.messages", "claude-haiku-5");
  const agentToolModels = readAgentToolModels(
    agent({
      models: { haiku: { description: "Cheap lookups", model: haiku } },
    }),
  );
  const graph = {
    nodesByNodeId: new Map([
      [
        ROOT_COMPILED_AGENT_NODE_ID,
        {
          agent: {
            tools: [{ agentToolModels, sourceId: TOOL_SOURCE.sourceId }],
          },
        },
      ],
    ]),
  };

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("reads the live model again from the tool's module", async () => {
    vi.stubEnv("NODE_ENV", "production");
    const model = await resolveRuntimeModelReference(
      { id: "anthropic/claude-haiku-5", source: TOOL_SOURCE, sourceModelOption: "haiku" },
      { graph, nodeId: undefined },
    );

    expect(model).toBe(haiku);
  });

  it("explains an option a later deployment removed", async () => {
    vi.stubEnv("NODE_ENV", "production");
    await expect(
      resolveRuntimeModelReference(
        { id: "anthropic/claude-haiku-5", source: TOOL_SOURCE, sourceModelOption: "sonnet" },
        { graph, nodeId: undefined },
      ),
    ).rejects.toThrow(
      'The model option "sonnet" this session chose is no longer one of the agent({ models }) options in "tools/agent.ts".',
    );
  });

  it("does not load mock-model-adapter in production until mock models are requested", async () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("EVE_MOCK_AUTHORED_MODELS", "");
    vi.resetModules();
    let adapterLoaded = false;
    vi.doMock("./mock-model/mock-model-adapter.js", async (importOriginal) => {
      adapterLoaded = true;
      return await importOriginal();
    });
    try {
      const fresh = await import("#models/resolve-model.js");
      expect(adapterLoaded).toBe(false);

      const prodModel = await fresh.resolveRuntimeModelReference({ id: "openai/gpt-5.4" });
      expect(prodModel).toBe("openai/gpt-5.4");
      expect(adapterLoaded).toBe(false);

      vi.stubEnv("EVE_MOCK_AUTHORED_MODELS", "1");
      const mock = await fresh.resolveRuntimeModelReference({ id: "eve-mock/lazy-check" });
      expect(adapterLoaded).toBe(true);
      expect(mock).toMatchObject({
        modelId: "eve-mock/lazy-check",
        provider: "eve-runtime-mock",
      });
    } finally {
      vi.doUnmock("./mock-model/mock-model-adapter.js");
      vi.resetModules();
    }
  });
});

function metadataSource(metadata: ModelMetadata = BUILD_METADATA) {
  return vi.fn(async () => metadata);
}

function createLanguageModel(provider: string, modelId: string): LanguageModel {
  return {
    specificationVersion: "v2",
    provider,
    modelId,
    supportedUrls: {},
    doGenerate: async () => {
      throw new Error("not implemented");
    },
    doStream: async () => {
      throw new Error("not implemented");
    },
  } as LanguageModel;
}
