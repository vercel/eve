import { describe, expect, it } from "vitest";

import { disableTool } from "#tools/definition.js";
import { compileFromMemory } from "#testing/compile-from-memory.js";
import { defineChannel, POST } from "#definitions/authoring/channel.js";
import { defineMcpClientConnection } from "#definitions/authoring/connections/mcp.js";
import { defineInstructions } from "#definitions/authoring/instructions.js";
import { defineSchedule } from "#definitions/authoring/schedule.js";
import { buildVercelAgentSummary } from "#internal/nitro/host/build-vercel-agent-summary.js";
import {
  normalizeChannelKindForDisplay,
  VERCEL_EVE_AGENT_SUMMARY_KIND,
  VERCEL_EVE_AGENT_SUMMARY_VERSION,
} from "#internal/vercel-agent-summary.js";

const GENERATOR_VERSION = "0.0.0-test";

describe("buildVercelAgentSummary", () => {
  it.each([
    { publicRoutePrefix: undefined, urlPath: "/eve/v1/hooks/issues" },
    { publicRoutePrefix: "/support/", urlPath: "/support/eve/v1/hooks/issues" },
    { publicRoutePrefix: "/eve/support", urlPath: "/eve/support/v1/hooks/issues" },
  ])("reports opted-in event receivers at $urlPath", async ({ publicRoutePrefix, urlPath }) => {
    const auth = {
      getToken: async () => ({ token: "credential" }),
      vercelConnect: {
        connector: "oauth/issues",
        experimental_events: {
          createAdapter: async () => {
            throw new Error("must not create an adapter during build");
          },
          verify: async () => {
            throw new Error("must not verify a delivery during build");
          },
        },
      },
    };
    const { agentConfig, hostMetadata } = await compileFromMemory({
      connections: Object.fromEntries(
        ["issues", "read-only"].map((name) => [
          name,
          defineMcpClientConnection({
            url: "https://issues.example/mcp",
            description: "Issues",
            auth,
            experimental: name === "issues" ? { events: { onEvent() {} } } : undefined,
          }),
        ]),
      ),
      model: "openai/gpt-5.4",
    });
    const summary = buildVercelAgentSummary({ agentConfig, hostMetadata, publicRoutePrefix });
    expect(summary.connections.find((entry) => entry.name === "issues")).toEqual({
      name: "issues",
      description: "Issues",
      url: "https://issues.example/mcp",
      logicalPath: "connections/issues.ts",
      type: "mcp",
      vercelConnect: { connector: "oauth/issues" },
      experimental_events: { method: "POST", urlPath },
    });
    expect(summary.connections.find((entry) => entry.name === "read-only")).not.toHaveProperty(
      "experimental_events",
    );
  });

  it("projects the effective compiled manifest into the public summary", async () => {
    const { agentConfig, hostMetadata } = await compileFromMemory({
      model: "openai/gpt-5.4",
      instructions: {
        summary: defineInstructions({ content: "Resolved instructions.", role: "user" }),
      },
      channels: {
        custom: defineChannel({
          routes: [POST("/custom", async () => new Response("ok"))],
        }),
      },
      schedules: {
        digest: defineSchedule({ cron: "0 9 * * *", content: "Run the digest." }),
      },
      name: "summary-agent",
      skills: [{ description: "Research skill.", name: "research" }],
      tools: [{ description: "Fetch weather.", name: "weather" }],
    });

    const summary = buildVercelAgentSummary({
      agentConfig,
      generatorVersion: GENERATOR_VERSION,
      hostMetadata,
    });

    expect(summary).toMatchObject({
      agent: { modelId: "openai/gpt-5.4", name: "summary-agent" },
      generatorVersion: GENERATOR_VERSION,
      kind: VERCEL_EVE_AGENT_SUMMARY_KIND,
      schemaVersion: VERCEL_EVE_AGENT_SUMMARY_VERSION,
    });
    expect(summary.instructions).toContainEqual({
      content: "Resolved instructions.",
      logicalPath: "instructions/summary.ts",
      role: "user",
      sourceKind: "module",
    });
    expect(summary.tools).toContainEqual({
      description: "Fetch weather.",
      logicalPath: "tools/weather.ts",
      name: "weather",
    });
    expect(summary.skills).toContainEqual(
      expect.objectContaining({
        description: "Research skill.",
        name: "research",
      }),
    );
    expect(summary.schedules).toContainEqual({
      cron: "0 9 * * *",
      logicalPath: "schedules/digest.ts",
      name: "digest",
    });
    expect(summary.channels).toContainEqual(
      expect.objectContaining({ method: "POST", name: "custom", urlPath: "/custom" }),
    );
  });

  it("omits disabled tools from the published catalog", async () => {
    const { agentConfig, hostMetadata } = await compileFromMemory({
      model: "openai/gpt-5.4",
      tools: { agent: disableTool() },
    });
    const summary = buildVercelAgentSummary({
      agentConfig,
      hostMetadata,
    });
    expect(summary.tools.map(({ name }) => name)).not.toContain("agent");
  });

  it("surfaces the installed package version by default", async () => {
    const { agentConfig, hostMetadata } = await compileFromMemory({ model: "openai/gpt-5.4" });
    const summary = buildVercelAgentSummary({ agentConfig, hostMetadata });

    expect(summary.generatorVersion.length).toBeGreaterThan(0);
  });
});

describe("normalizeChannelKindForDisplay", () => {
  it("normalizes well-known kinds to the closed display set", () => {
    expect(normalizeChannelKindForDisplay("slack")).toBe("slack");
    expect(normalizeChannelKindForDisplay("weather-slack")).toBe("slack");
    expect(normalizeChannelKindForDisplay("HTTP")).toBe("http");
    expect(normalizeChannelKindForDisplay("stripe-webhook")).toBe("webhook");
    expect(normalizeChannelKindForDisplay("custom-kind")).toBe("unknown");
    expect(normalizeChannelKindForDisplay(undefined)).toBe("unknown");
  });
});
