import { describe, expect, it } from "vitest";

import { defineChannel, POST } from "#definitions/authoring/channel.js";
import { defineMcpClientConnection } from "#definitions/authoring/connections/mcp.js";
import { defineOpenAPIConnection } from "#definitions/authoring/connections/openapi.js";
import type { RuntimeAgentDefinition } from "#hosts/runtime/blueprint.js";
import { buildExternalResourcesSnapshot } from "#internal/external-resources.js";

describe("external resources", () => {
  it("projects complete connection and channel requirements", () => {
    const slackChannel = Object.assign(
      defineChannel({
        routes: [POST("/eve/v1/slack", async () => new Response("ok"))],
      }),
      {
        manifest: {
          $type: "https://docs.slack.dev/reference/app-manifest/",
          display_information: { name: "slack" },
        },
        vercelConnect: {
          connector: "slack/my-agent",
          requirement: {
            reference: "connector:slack/my-agent",
            service: "slack",
            subjectTypes: ["app"] as const,
            method: "slack",
          },
        },
      },
    );
    const agentConfig: RuntimeAgentDefinition = {
      channels: { slack: slackChannel },
      connections: {
        linear: defineMcpClientConnection({
          auth: {
            getToken: async () => ({ token: "t" }),
            vercelConnect: {
              connector: "linear/my-agent",
              requirement: {
                reference: "connector:linear/my-agent",
                service: "linear",
                subjectTypes: ["user"],
                method: "oauth",
              },
            },
          } as never,
          description: "Linear",
          url: "https://mcp.linear.app/mcp",
        }),
        legacy: defineMcpClientConnection({
          auth: {
            getToken: async () => ({ token: "t" }),
            vercelConnect: { connector: "legacy" },
          } as never,
          description: "Legacy",
          url: "https://example.com/mcp",
        }),
      },
      model: "openai/gpt-5.4",
      name: "my-agent",
    };

    const snapshot = buildExternalResourcesSnapshot({
      agentConfig,
      generatorVersion: "1.2.3",
    });

    expect(snapshot.resources).toEqual([
      expect.objectContaining({
        credentials: {
          method: "oauth",
          reference: "connector:linear/my-agent",
          service: "linear",
          subjectTypes: ["user"],
        },
        kind: "connection",
        name: "linear",
        protocol: { type: "mcp", url: "https://mcp.linear.app/mcp" },
      }),
    ]);
  });

  it("rejects Connect-backed OpenAPI connections without an explicit baseUrl", () => {
    const agentConfig: RuntimeAgentDefinition = {
      connections: {
        example: defineOpenAPIConnection({
          auth: {
            getToken: async () => ({ token: "t" }),
            vercelConnect: {
              connector: "example",
              requirement: {
                reference: "connector:example",
                service: "example",
                subjectTypes: ["user"],
              },
            },
          } as never,
          description: "Example API",
          spec: { openapi: "3.0.0", info: { title: "Example", version: "1.0.0" }, paths: {} },
        }),
      },
      model: "openai/gpt-5.4",
      name: "my-agent",
    };

    expect(() =>
      buildExternalResourcesSnapshot({ agentConfig, generatorVersion: "1.2.3" }),
    ).toThrow('Connect-backed OpenAPI connection "example" must set baseUrl explicitly.');
  });

  it("includes requirements declared by nested subagents", () => {
    const requirement = {
      reference: "connector:linear/worker",
      service: "linear",
      subjectTypes: ["user" as const],
      method: "oauth",
    };
    const agentConfig: RuntimeAgentDefinition = {
      model: "openai/gpt-5.4",
      name: "root",
      subagents: {
        worker: {
          connections: {
            linear: defineMcpClientConnection({
              auth: {
                getToken: async () => ({ token: "t" }),
                vercelConnect: { connector: "linear/worker", requirement },
              } as never,
              description: "Linear",
              url: "https://mcp.linear.app/mcp",
            }),
          },
          description: "Worker",
          model: "openai/gpt-5.4",
          name: "worker",
        },
      },
    };

    expect(
      buildExternalResourcesSnapshot({ agentConfig, generatorVersion: "1.2.3" }).resources,
    ).toEqual([
      expect.objectContaining({
        credentials: requirement,
        kind: "connection",
        name: "linear",
        protocol: { type: "mcp", url: "https://mcp.linear.app/mcp" },
      }),
    ]);
  });
});
