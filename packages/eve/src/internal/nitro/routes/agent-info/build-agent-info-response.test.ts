import { describe, expect, expectTypeOf, it } from "vitest";
import type { AgentInfoResult } from "#client/agent-info-types.js";
import { parseHealthResult, type HealthResult } from "#client/health-schema.js";
import { parseAgentInfoResult } from "#client/agent-info-schema.js";
import { buildAgentInfoResponse } from "#internal/nitro/routes/agent-info/build-agent-info-response.js";
import { defineMemory } from "#public/memory/index.js";
import { compileFromMemory } from "#testing/compile-from-memory.js";
import { webSearch } from "#tools/provided/web-search.js";
describe("buildAgentInfoResponse", () => {
  it("keeps the public inspection and health contracts aligned with their validators", () => {
    type ValidatedInfo = Extract<
      ReturnType<typeof parseAgentInfoResult>,
      { success: true }
    >["data"];
    type ValidatedHealth = Extract<ReturnType<typeof parseHealthResult>, { success: true }>["data"];
    expectTypeOf<AgentInfoResult>().toEqualTypeOf<ValidatedInfo>();
    expectTypeOf<HealthResult>().toEqualTypeOf<ValidatedHealth>();
  });

  it("projects agent info from the AgentConfig and static host metadata", async () => {
    const { agentConfig, hostMetadata } = await compileFromMemory({
      model: "openai/gpt-5.4",
      name: "info-agent",
      tools: [{ name: "weather" }],
    });

    const response = buildAgentInfoResponse(
      { agentConfig, hostMetadata, schedules: [] },
      {
        gatewayCredentials: { apiKey: true, oidc: false },
        mode: "development",
      },
    );

    expect(response).toMatchObject({
      agent: {
        model: {
          endpoint: { connected: true, credential: "api-key", kind: "gateway" },
          id: "openai/gpt-5.4",
          routing: { kind: "gateway", target: "openai" },
        },
        name: "info-agent",
        nodeId: "__root__",
      },
      capabilities: { devRoutes: true },
      kind: "eve-agent-info",
      version: 5,
    });
    expect(response.tools.static).toContainEqual(
      expect.objectContaining({
        name: "weather",
        owner: { kind: "application" },
        sourceKind: "module",
      }),
    );
  });

  it("reports a memory", async () => {
    const { agentConfig, hostMetadata } = await compileFromMemory({
      model: "openai/gpt-5.4",
      memory: {
        profile: defineMemory({
          description: "Caller profile.",
          provider: {
            recall: { "turn.started": async () => null },
            tools: async () => ({}),
          },
          scope: "user_1",
        }),
      },
    });
    const response = buildAgentInfoResponse(
      { agentConfig, hostMetadata, schedules: [] },
      {
        gatewayCredentials: { apiKey: false, oidc: false },
        mode: "production",
      },
    );

    expect(response.memories).toContainEqual(
      expect.objectContaining({
        description: "Caller profile.",
        slot: "profile",
      }),
    );
    expect(response.agent.config.binding).not.toHaveProperty("usage");
    expect(response.memories[0]?.binding).not.toHaveProperty("usage");
    expect(parseAgentInfoResult(response).success).toBe(true);
  });

  it("derives kernel effects from active framework-owned canonical slots", async () => {
    const { agentConfig, hostMetadata } = await compileFromMemory({ model: "openai/gpt-5.4" });
    const response = buildAgentInfoResponse(
      { agentConfig, hostMetadata, schedules: [] },
      {
        gatewayCredentials: { apiKey: false, oidc: false },
        mode: "production",
      },
    );

    expect(response.kernelEffects).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ action: "subagent-call", kind: "dispatch" }),
      ]),
    );
  });

  it("reports an authored webSearch sentinel as a prepared provider effect", async () => {
    const { agentConfig, hostMetadata } = await compileFromMemory({
      model: "openai/gpt-5.4",
      tools: {
        web_search: webSearch({ provider: "parallel" }),
      },
    });
    const response = buildAgentInfoResponse(
      { agentConfig, hostMetadata, schedules: [] },
      {
        gatewayCredentials: { apiKey: false, oidc: false },
        mode: "production",
      },
    );

    expect(response.kernelEffects).toContainEqual(
      expect.objectContaining({
        kind: "provider-tool",
        sourceId: expect.stringContaining("tools/web_search.ts"),
      }),
    );
  });

  it("only exposes the priority tier from providerOptions", async () => {
    const { agentConfig, hostMetadata } = await compileFromMemory({
      model: "openai/gpt-5.4",
      name: "info-agent",
    });
    const withPriority = {
      ...agentConfig,
      modelOptions: {
        providerOptions: {
          gateway: {
            byok: { openai: [{ apiKey: "sk-canary-byok" }] },
            serviceTier: "priority",
          },
          openai: {
            apiKey: "sk-canary-direct",
            headers: { authorization: "Bearer canary-header" },
            reasoningEffort: "high",
            metadata: { workspace: "sk-canary-unrecognized" },
          },
        },
      },
    };

    const response = buildAgentInfoResponse(
      { agentConfig: withPriority as never, hostMetadata, schedules: [] },
      {
        gatewayCredentials: { apiKey: false, oidc: false },
        mode: "production",
      },
    );

    const serialized = JSON.stringify(response);
    expect(serialized).not.toContain("sk-canary-byok");
    expect(serialized).not.toContain("sk-canary-direct");
    expect(serialized).not.toContain("canary-header");
    expect(serialized).not.toContain("sk-canary-unrecognized");
    expect(response.agent.model.providerOptions).toEqual({
      gateway: { serviceTier: "priority" },
    });

    const customTierResponse = buildAgentInfoResponse(
      {
        agentConfig: {
          ...agentConfig,
          modelOptions: { providerOptions: { gateway: { serviceTier: "sk-canary-tier" } } },
        } as never,
        hostMetadata,
        schedules: [],
      },
      {
        gatewayCredentials: { apiKey: false, oidc: false },
        mode: "production",
      },
    );
    expect(customTierResponse.agent.model.providerOptions).toBeUndefined();
    expect(JSON.stringify(customTierResponse)).not.toContain("sk-canary-tier");
  });
});
