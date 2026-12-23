import { MockLanguageModelV4 } from "ai/test";
import { describe, expect, it } from "vitest";

import { AgentIdentityKey, AgentSessionRuntimeOverridesKey, SessionIdKey } from "#context/keys.js";
import { defineAgent } from "#definitions/authoring/agent.js";
import { defineRemoteAgent } from "#definitions/authoring/remote-agent.js";
import { bindingOf } from "#definitions/remote.js";
import { defineDynamic } from "#dynamic/definition.js";
import { resolveRemoteAgentStreamHeaders } from "#execution/agent-sessions/remote.js";
import { buildRunContext } from "#execution/runtime-context.js";
import { deserializeContext, serializeContext } from "#execution/session/serialize-context.js";
import { holdSessionAgent } from "#execution/session/session-agent.js";
import { enterSessionProjection } from "#harness/session-machine/current.js";
import {
  collectSubagentRegistries,
  sessionAgentFromConfig,
} from "#hosts/runtime/lower-agent-config.js";
import { buildAgentInfoResponse } from "#internal/nitro/routes/agent-info/build-agent-info-response.js";
import { formatLanguageModelGatewayId } from "#internal/runtime-model.js";
import { defineModel, isDefinedModel } from "#models/definition.js";
import { configuredModelIdOf } from "#models/options.js";
import { inheritParentModel } from "#subagents/inherit-parent-model.js";
import { normalizeDynamicSubagentAgentConfig } from "#subagents/dynamic-agent-config.js";
import { createMinimalHostMetadata } from "#testing/compile-from-memory.js";
import { createModelMetadata } from "#internal/model-catalog.js";
import { textStreamResult } from "#testing/scripted-model.js";
import { agent as agentTool } from "#tools/framework/agent-entry.js";

function makeSdkModel() {
  return new MockLanguageModelV4({
    doStream: async () => textStreamResult("ok"),
    modelId: "claude-sonnet-4-5",
    provider: "anthropic.messages",
  });
}

function makeDefinedModel() {
  return defineModel({
    auth: {
      getToken: async () => ({ token: "secret-model-token" }),
    },
    authKey: "custom-auth",
    create: () => makeSdkModel(),
    id: "openai/gpt-5.4",
  });
}

function makeRunInput() {
  return {
    adapter: { kind: "http" as const },
    auth: null,
    channelName: "http",
    input: { message: "hello" },
    requestId: "req-1",
  };
}

describe("polymorphic authored-model and dynamic-sentinel contract matrix", () => {
  const sdkModel = makeSdkModel();
  const definedModel = makeDefinedModel();
  const dynamicModel = defineDynamic(() => "openai/gpt-5.4");
  const plainFunctionModel = (() => "openai/gpt-5.4") as never;

  const variants = [
    {
      expectedId: "openai/gpt-5.4",
      expectedInfoId: "openai/gpt-5.4",
      label: "gateway string",
      model: "openai/gpt-5.4" as unknown,
    },
    {
      expectedId: "openai/gpt-5.4",
      expectedInfoId: "openai/gpt-5.4",
      label: "defineModel()",
      model: definedModel as unknown,
    },
    {
      expectedId: formatLanguageModelGatewayId(sdkModel),
      expectedInfoId: formatLanguageModelGatewayId(sdkModel),
      label: "AI SDK LanguageModel",
      model: sdkModel as unknown,
    },
    {
      expectedId: undefined,
      expectedInfoId: undefined,
      label: "defineDynamic()",
      model: dynamicModel as unknown,
    },
    {
      expectedId: undefined,
      expectedInfoId: undefined,
      label: "plain function",
      model: plainFunctionModel as unknown,
    },
    {
      expectedId: undefined,
      expectedInfoId: undefined,
      label: "omitted",
      model: undefined as unknown,
    },
  ] as const;

  it.each(variants)(
    "extracts plain model ID consistently across runtime context, serialization, remote binding, and agent info for $label",
    async ({ expectedId, expectedInfoId, model }) => {
      const definedModel = makeDefinedModel();
      expect(configuredModelIdOf(model)).toBe(expectedId);
      if (expectedId !== undefined) {
        expect(expectedId).not.toContain("secret-model-token");
        expect(expectedId).not.toContain("custom-auth");
      }

      const agentConfig = {
        id: "matrix-agent",
        ...(model !== undefined && { model }),
        name: "matrix-agent",
      } as never;
      const agent = sessionAgentFromConfig(agentConfig);
      const release = holdSessionAgent(agent);
      try {
        const ctx = buildRunContext({ agent, run: makeRunInput() });
        ctx.set(SessionIdKey, "sess-matrix-1");
        enterSessionProjection(ctx, undefined);
        expect(ctx.get(AgentIdentityKey)?.defaultModelId).toBe(expectedId);
        expect(bindingOf(ctx, "subagents/remote").model).toBe(expectedId);

        const serialized = serializeContext(ctx);
        const restored = await deserializeContext(serialized);
        enterSessionProjection(restored, undefined);
        expect(restored.get(AgentIdentityKey)?.defaultModelId).toBe(expectedId);
        expect(bindingOf(restored, "subagents/remote").model).toBe(expectedId);
        expect(restored.get(AgentIdentityKey)?.defaultModelId).not.toBe(definedModel.authKey);
      } finally {
        release();
      }

      const hostMetadata = createMinimalHostMetadata({
        agentConfig,
        agentName: "matrix-agent",
        appRoot: process.cwd(),
      });
      const info = buildAgentInfoResponse(
        { agentConfig, hostMetadata, schedules: [] },
        { gatewayCredentials: { apiKey: false, oidc: false }, mode: "production" },
      );
      expect(info.agent.model.id).toBe(expectedInfoId);
    },
  );

  it("resolves DefinedModel and LanguageModel in sessionAgentFromConfig().resolveModel with strict security boundaries", async () => {
    const owned = makeDefinedModel();
    const otherDefined = defineModel({
      auth: { getToken: async () => ({ token: "other-token" }) },
      authKey: "other-auth",
      create: () => makeSdkModel(),
      id: "anthropic/claude-sonnet-5",
    });
    const sdk = makeSdkModel();

    const definedAgent = sessionAgentFromConfig({
      compaction: { model: owned as never },
      id: "defined-agent",
      model: owned,
      name: "defined-agent",
      tools: {
        agent: agentTool({
          models: {
            custom: { description: "Custom defined model", model: otherDefined },
            sdk: { description: "SDK model", model: sdk },
          },
        }) as never,
      },
    });

    await expect(definedAgent.resolveModel!({ id: "openai/gpt-5.4" })).resolves.toBe(owned);
    await expect(
      definedAgent.resolveModel!({
        id: "openai/gpt-5.4",
        source: { logicalPath: "agent.ts", sourceId: "agent.ts", sourceKind: "module" },
      }),
    ).resolves.toBe(owned);

    const mismatchedIdResult = await definedAgent.resolveModel!({
      id: "anthropic/claude-sonnet-5",
      source: { logicalPath: "agent.ts", sourceId: "agent.ts", sourceKind: "module" },
    });
    expect(mismatchedIdResult).not.toBe(owned);
    expect(isDefinedModel(mismatchedIdResult)).toBe(false);

    const compactionResult = await definedAgent.resolveModel!({
      id: "openai/gpt-5.4",
      sourceField: "compaction.model",
    });
    expect(compactionResult).not.toBe(owned);
    expect(isDefinedModel(compactionResult)).toBe(false);

    await expect(
      definedAgent.resolveModel!({
        id: "anthropic/claude-sonnet-5",
        sourceModelOption: "custom",
      }),
    ).resolves.toBe(otherDefined);

    const mismatchedOptionResult = await definedAgent.resolveModel!({
      id: "openai/different-model",
      sourceModelOption: "custom",
    });
    expect(mismatchedOptionResult).not.toBe(otherDefined);
    expect(isDefinedModel(mismatchedOptionResult)).toBe(false);

    await expect(
      definedAgent.resolveModel!({
        id: "anthropic/claude-sonnet-4.5",
        sourceModelOption: "sdk",
      }),
    ).resolves.toBe(sdk);

    const sdkAgent = sessionAgentFromConfig({
      id: "sdk-agent",
      model: sdk,
      name: "sdk-agent",
    });
    await expect(sdkAgent.resolveModel!({ id: formatLanguageModelGatewayId(sdk) })).resolves.toBe(
      sdk,
    );
    await expect(sdkAgent.resolveModel!({ id: sdk.modelId })).resolves.toBe(sdk);
    await expect(
      sdkAgent.resolveModel!({
        id: "anthropic/canonical-alias",
        source: { logicalPath: "agent.ts", sourceId: "agent.ts", sourceKind: "module" },
      }),
    ).resolves.toBe(sdk);
  });

  it("preserves parent DefinedModel only when inherited and preserves parent LanguageModel for dynamic subagents", async () => {
    const owned = makeDefinedModel();
    const sdk = makeSdkModel();
    const metadata = () =>
      Promise.resolve(
        createModelMetadata({
          catalog: {
            models: [
              {
                providers: [
                  {
                    contextWindowTokens: 400_000,
                    maxOutputTokens: 32_000,
                    provider: "openai",
                    providerModelId: "gpt-5.4",
                  },
                ],
                slug: "openai/gpt-5.4",
              },
            ],
            providerAliases: {},
          },
          fetchedAt: "2026-01-01T00:00:00.000Z",
        }),
      );

    const definedParent = sessionAgentFromConfig({
      id: "defined-parent",
      model: owned,
      name: "defined-parent",
      subagents: {
        worker: defineDynamic(() =>
          inheritParentModel(defineAgent({ description: "Worker.", model: owned.id })),
        ),
      },
    });
    const parentCtx = buildRunContext({ agent: definedParent, run: makeRunInput() });

    const inheritedConfig = await normalizeDynamicSubagentAgentConfig({
      modelMetadata: metadata,
      name: "worker",
      parentModel: { contextWindowTokens: 400_000, credentialed: true, id: owned.id },
      state: parentCtx,
      value: inheritParentModel(defineAgent({ description: "Worker.", model: owned.id })),
    });
    expect(inheritedConfig.model.credentialed).toBe(true);

    const inheritedChild = sessionAgentFromConfig(
      {
        id: "defined-parent",
        model: owned,
        name: "defined-parent",
        subagents: {
          worker: defineDynamic(() =>
            inheritParentModel(defineAgent({ description: "Worker.", model: owned.id })),
          ),
        },
      },
      {
        dynamicSubagentAgentConfig: inheritedConfig,
        nodeId: "subagents/worker",
      },
    );
    expect(inheritedChild.config?.model).toBe(owned);
    await expect(inheritedChild.resolveModel!({ id: owned.id })).resolves.toBe(owned);

    const plainStringConfig = await normalizeDynamicSubagentAgentConfig({
      modelMetadata: metadata,
      name: "worker",
      parentModel: { contextWindowTokens: 400_000, credentialed: true, id: owned.id },
      state: parentCtx,
      value: defineAgent({ description: "Worker.", model: owned.id }),
    });
    expect(plainStringConfig.model.credentialed).toBeUndefined();
    expect(plainStringConfig.model.source).toBeUndefined();

    const gatewayChild = sessionAgentFromConfig(
      {
        id: "defined-parent",
        model: owned,
        name: "defined-parent",
        subagents: {
          worker: defineDynamic(() => defineAgent({ description: "Worker.", model: owned.id })),
        },
      },
      {
        dynamicSubagentAgentConfig: plainStringConfig,
        nodeId: "subagents/worker",
      },
    );
    expect(gatewayChild.config?.model).toBe(owned.id);
    const gatewayResolved = await gatewayChild.resolveModel!({ id: owned.id });
    expect(gatewayResolved).not.toBe(owned);
    expect(isDefinedModel(gatewayResolved)).toBe(false);

    const sdkChild = sessionAgentFromConfig(
      {
        id: "sdk-parent",
        model: sdk,
        name: "sdk-parent",
        subagents: {
          worker: defineDynamic(() =>
            defineAgent({ description: "Worker.", model: formatLanguageModelGatewayId(sdk) }),
          ),
        },
      },
      {
        dynamicSubagentAgentConfig: {
          description: "Worker.",
          model: { id: formatLanguageModelGatewayId(sdk) },
        },
        nodeId: "subagents/worker",
      },
    );
    expect(sdkChild.config?.model).toBe(sdk);
    await expect(sdkChild.resolveModel!({ id: formatLanguageModelGatewayId(sdk) })).resolves.toBe(
      sdk,
    );
  });

  it("wires agent({ models: resolveFn }) into parentModelLayerFor so child resolver callbacks run", async () => {
    const metadata = () =>
      Promise.resolve(
        createModelMetadata({
          catalog: {
            models: [
              {
                providers: [
                  {
                    contextWindowTokens: 128_000,
                    maxOutputTokens: 16_000,
                    provider: "openai",
                    providerModelId: "gpt-5.4-mini",
                  },
                ],
                slug: "openai/gpt-5.4-mini",
              },
            ],
            providerAliases: {},
          },
          fetchedAt: "2026-01-01T00:00:00.000Z",
        }),
      );
    let callbackModel: string | undefined;
    const parentAgent = sessionAgentFromConfig(
      {
        id: "resolver-agent",
        model: "openai/gpt-5.4",
        name: "resolver-agent",
        tools: {
          agent: agentTool({
            models: async (selection) => {
              callbackModel = selection.model;
              return { model: "openai/gpt-5.4-mini", reasoning: "low" };
            },
          }) as never,
        },
      },
      { modelMetadata: metadata },
    );

    const harness = await parentAgent.harness();
    const parentLayer = harness.layers.find((layer) => layer.id === "eve.model.parent");
    expect(parentLayer).toBeDefined();

    const ctx = buildRunContext({ agent: parentAgent, run: makeRunInput() });
    ctx.set(SessionIdKey, "sess-resolver-1");
    enterSessionProjection(ctx, undefined);
    ctx.set(AgentSessionRuntimeOverridesKey, {
      model: {
        id: "fast-tier",
        source: {
          exportName: "default",
          logicalPath: "tools/agent.ts",
          sourceId: "inline:resolver-agent:tool:agent",
          sourceKind: "module",
        },
        sourceModelResolver: true,
      },
    });

    const resolved = await parentLayer!.resolveModel!(
      {
        container: ctx,
        ctx,
        where: { model: { purpose: "turn" } },
      } as never,
      async () => ({ reference: { id: "fallback" } }),
    );
    expect(callbackModel).toBe("fast-tier");
    expect(resolved?.reference.id).toBe("openai/gpt-5.4-mini");
    expect(resolved?.reference.reasoning).toBe("low");
  });

  it("collects descendant subagent registries so nested remote stream credentials resolve", async () => {
    const rootConfig = {
      id: "root-remote-tree",
      model: "openai/gpt-5.4",
      name: "root-remote-tree",
      subagents: {
        reviewer: {
          description: "Reviewer.",
          model: "openai/gpt-5.4",
          subagents: {
            partner: defineRemoteAgent({
              description: "Nested partner.",
              headers: { "x-nested-stream": "verified" },
              url: "https://partner.example.com",
            }),
          },
        },
      },
    };
    const subagentRegistries = collectSubagentRegistries(rootConfig, "root-remote-tree");
    const headers = await resolveRemoteAgentStreamHeaders({
      name: "partner",
      resolverId: "subagents/reviewer/subagents/partner",
      subagentRegistries,
      url: "https://partner.example.com",
    });
    expect(headers).toEqual({ "x-nested-stream": "verified" });
  });
});
