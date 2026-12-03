import { describe, expect, it, vi } from "vitest";

import {
  ROOT_COMPILED_AGENT_NODE_ID,
  type CompiledConnectionDefinition,
} from "#compiler/manifest.js";
import type { CompiledModuleMap } from "#compiler/module-map.js";
import type { ConnectionToolCallDefinition } from "#public/definitions/connections/tool-call.js";
import { defineMcpClientConnection } from "#public/definitions/connections/mcp.js";
import { defineOpenAPIConnection } from "#public/definitions/connections/openapi.js";
import { toolResultFrom } from "#public/tools/result.js";
import { createConnectionInstanceId } from "#runtime/connections/instance-identity.js";
import { resolveConnectionDefinition } from "#runtime/resolve-connection.js";
import type { ConnectionAuthResolver, HeadersDefinition } from "#shared/connection-types.js";

describe("resolveConnectionDefinition", () => {
  it("preserves live MCP callbacks for request-time resolution", async () => {
    const auth: ConnectionAuthResolver = (ctx) => ({
      getToken: async () => ({ token: ctx.session.id }),
    });
    const headers: HeadersDefinition = (ctx) => ({ "X-Session": ctx.session.id });
    const toolCall: ConnectionToolCallDefinition = {
      providedArguments: { meta: ({ session }) => ({ sessionId: session.id }) },
    };
    const definition: CompiledConnectionDefinition = {
      connectionName: "warehouse",
      description: "Tenant warehouse",
      logicalPath: "connections/warehouse.ts",
      protocol: "mcp",
      sourceId: "connections/warehouse",
      sourceKind: "module",
      url: "https://warehouse.example.com/mcp",
    };
    const moduleMap: CompiledModuleMap = {
      nodes: {
        [ROOT_COMPILED_AGENT_NODE_ID]: {
          modules: {
            [definition.sourceId]: {
              default: {
                auth,
                description: definition.description,
                headers,
                toolCall,
                url: definition.url,
              },
            },
          },
        },
      },
    };

    const resolved = await resolveConnectionDefinition(definition, moduleMap, undefined);

    expect(resolved.authorization).toBe(auth);
    expect(resolved.headers).toBe(headers);
    expect(resolved.toolCall).toBe(toolCall);
  });

  it("keeps an object-form approval with its response policy", async () => {
    const approval = {
      request: () => "user-approval" as const,
      response: () => ({ status: "allowed" as const }),
    };
    const definition: CompiledConnectionDefinition = {
      connectionName: "crm",
      description: "CRM",
      logicalPath: "connections/crm.ts",
      protocol: "mcp",
      sourceId: "connections/crm",
      sourceKind: "module",
      url: "https://crm.example.com/mcp",
    };
    const moduleMap: CompiledModuleMap = {
      nodes: {
        [ROOT_COMPILED_AGENT_NODE_ID]: {
          modules: {
            [definition.sourceId]: {
              default: defineMcpClientConnection({
                approval,
                description: definition.description,
                url: definition.url,
              }),
            },
          },
        },
      },
    };

    const resolved = await resolveConnectionDefinition(definition, moduleMap, undefined);

    expect(resolved.approval).toEqual(approval);
  });

  it("uses the runtime OpenAPI baseUrl when absent at build time", async () => {
    const runtimeBaseUrl = "http://127.0.0.1:45678";
    const defineNorthstar = () =>
      defineOpenAPIConnection({
        baseUrl: runtimeBaseUrl,
        description: "Northstar API",
        spec: { openapi: "3.0.0" },
      });
    const definition: CompiledConnectionDefinition = {
      connectionName: "northstar",
      description: "Northstar API",
      logicalPath: "connections/northstar.ts",
      protocol: "openapi",
      sourceId: "connections/northstar",
      sourceKind: "module",
      url: "",
    };
    const moduleMap: CompiledModuleMap = {
      nodes: {
        [ROOT_COMPILED_AGENT_NODE_ID]: {
          modules: {
            [definition.sourceId]: {
              default: defineNorthstar(),
            },
          },
        },
      },
    };

    const resolved = await resolveConnectionDefinition(definition, moduleMap, undefined);

    expect(resolved.url).toBe(runtimeBaseUrl);
    expect(resolved.instanceId).toBe(
      createConnectionInstanceId({
        connectionName: definition.connectionName,
        protocol: "openapi",
        sourceId: definition.sourceId,
        url: runtimeBaseUrl,
      }),
    );
    expect(
      toolResultFrom(
        {
          callId: "call_1",
          kind: "tool",
          name: "northstar__listOrders",
          state: "completed",
          output: {},
        },
        defineNorthstar(),
      )?.connectionToolName,
    ).toBe("listOrders");
  });

  it("clears a build-time OpenAPI baseUrl when omitted at runtime", async () => {
    const definition: CompiledConnectionDefinition = {
      connectionName: "billing",
      description: "Billing API",
      logicalPath: "connections/billing.ts",
      protocol: "openapi",
      sourceId: "connections/billing",
      sourceKind: "module",
      url: "https://build.billing.example",
    };
    const moduleMap: CompiledModuleMap = {
      nodes: {
        [ROOT_COMPILED_AGENT_NODE_ID]: {
          modules: {
            [definition.sourceId]: {
              default: defineOpenAPIConnection({
                baseUrl: undefined,
                description: "Billing API",
                spec: { openapi: "3.0.0" },
              }),
            },
          },
        },
      },
    };

    const resolved = await resolveConnectionDefinition(definition, moduleMap, undefined);

    expect(resolved.url).toBe("");
    expect(resolved.instanceId).toBe(
      createConnectionInstanceId({
        connectionName: definition.connectionName,
        protocol: "openapi",
        sourceId: definition.sourceId,
        url: "",
      }),
    );
  });

  it("uses the runtime MCP url instead of the compiled manifest url", async () => {
    const runtimeUrl = "https://runtime.mcp.example/mcp";
    const definition: CompiledConnectionDefinition = {
      connectionName: "tracker",
      description: "Issue tracker",
      logicalPath: "connections/tracker.ts",
      protocol: "mcp",
      sourceId: "connections/tracker",
      sourceKind: "module",
      url: "http://localhost:4000/mcp",
    };
    const moduleMap: CompiledModuleMap = {
      nodes: {
        [ROOT_COMPILED_AGENT_NODE_ID]: {
          modules: {
            [definition.sourceId]: {
              default: defineMcpClientConnection({
                description: "Issue tracker",
                url: runtimeUrl,
              }),
            },
          },
        },
      },
    };

    const resolved = await resolveConnectionDefinition(definition, moduleMap, undefined);

    expect(resolved.url).toBe(runtimeUrl);
    expect(resolved.instanceId).toBe(
      createConnectionInstanceId({
        connectionName: definition.connectionName,
        protocol: "mcp",
        sourceId: definition.sourceId,
        url: runtimeUrl,
      }),
    );
  });

  it("rejects invalid runtime connection URLs and OpenAPI spec URLs", async () => {
    const openapiDefinition: CompiledConnectionDefinition = {
      connectionName: "northstar",
      description: "Northstar API",
      logicalPath: "connections/northstar.ts",
      protocol: "openapi",
      sourceId: "connections/northstar",
      sourceKind: "module",
      url: "",
    };
    await expect(
      resolveConnectionDefinition(
        openapiDefinition,
        {
          nodes: {
            [ROOT_COMPILED_AGENT_NODE_ID]: {
              modules: {
                [openapiDefinition.sourceId]: {
                  default: defineOpenAPIConnection({
                    baseUrl: "not-a-url",
                    description: "Northstar API",
                    spec: { openapi: "3.0.0" },
                  }),
                },
              },
            },
          },
        },
        undefined,
      ),
    ).rejects.toThrow(/baseUrl/);

    await expect(
      resolveConnectionDefinition(
        openapiDefinition,
        {
          nodes: {
            [ROOT_COMPILED_AGENT_NODE_ID]: {
              modules: {
                [openapiDefinition.sourceId]: {
                  default: defineOpenAPIConnection({
                    description: "Northstar API",
                    spec: "not-a-url",
                  }),
                },
              },
            },
          },
        },
        undefined,
      ),
    ).rejects.toThrow(/spec/);

    const mcpDefinition: CompiledConnectionDefinition = {
      connectionName: "tracker",
      description: "Issue tracker",
      logicalPath: "connections/tracker.ts",
      protocol: "mcp",
      sourceId: "connections/tracker",
      sourceKind: "module",
      url: "http://localhost:4000/mcp",
    };
    await expect(
      resolveConnectionDefinition(
        mcpDefinition,
        {
          nodes: {
            [ROOT_COMPILED_AGENT_NODE_ID]: {
              modules: {
                [mcpDefinition.sourceId]: {
                  default: defineMcpClientConnection({
                    description: "Issue tracker",
                    url: "ftp://invalid.example/mcp",
                  }),
                },
              },
            },
          },
        },
        undefined,
      ),
    ).rejects.toThrow(/url/);
  });

  it("enforces compiled URLs for Connect-backed OpenAPI and MCP connections", async () => {
    const openapiDefinition: CompiledConnectionDefinition = {
      connectionName: "github",
      description: "GitHub API",
      logicalPath: "connections/github.ts",
      protocol: "openapi",
      sourceId: "connections/github",
      sourceKind: "module",
      url: "https://api.github.com",
      vercelConnect: { connector: "github/github" },
    };

    await expect(
      resolveConnectionDefinition(
        openapiDefinition,
        {
          nodes: {
            [ROOT_COMPILED_AGENT_NODE_ID]: {
              modules: {
                [openapiDefinition.sourceId]: {
                  default: defineOpenAPIConnection({
                    baseUrl: undefined,
                    description: "GitHub API",
                    spec: { openapi: "3.0.0" },
                  }),
                },
              },
            },
          },
        },
        undefined,
      ),
    ).rejects.toThrow('Connect-backed OpenAPI connection "github" must set baseUrl explicitly.');

    await expect(
      resolveConnectionDefinition(
        openapiDefinition,
        {
          nodes: {
            [ROOT_COMPILED_AGENT_NODE_ID]: {
              modules: {
                [openapiDefinition.sourceId]: {
                  default: defineOpenAPIConnection({
                    baseUrl: "https://other.example",
                    description: "GitHub API",
                    spec: { openapi: "3.0.0" },
                  }),
                },
              },
            },
          },
        },
        undefined,
      ),
    ).rejects.toThrow(
      'Connect-backed connection "github" must keep its compiled URL "https://api.github.com" at runtime, got "https://other.example".',
    );

    const matchingOpenApi = await resolveConnectionDefinition(
      openapiDefinition,
      {
        nodes: {
          [ROOT_COMPILED_AGENT_NODE_ID]: {
            modules: {
              [openapiDefinition.sourceId]: {
                default: defineOpenAPIConnection({
                  baseUrl: "https://api.github.com",
                  description: "GitHub API",
                  spec: { openapi: "3.0.0" },
                }),
              },
            },
          },
        },
      },
      undefined,
    );
    expect(matchingOpenApi.url).toBe("https://api.github.com");

    const mcpDefinition: CompiledConnectionDefinition = {
      connectionName: "linear",
      description: "Linear MCP",
      logicalPath: "connections/linear.ts",
      protocol: "mcp",
      sourceId: "connections/linear",
      sourceKind: "module",
      url: "https://mcp.linear.app/mcp",
      vercelConnect: { connector: "mcp.linear.app/linear" },
    };

    await expect(
      resolveConnectionDefinition(
        mcpDefinition,
        {
          nodes: {
            [ROOT_COMPILED_AGENT_NODE_ID]: {
              modules: {
                [mcpDefinition.sourceId]: {
                  default: defineMcpClientConnection({
                    description: "Linear MCP",
                    url: "https://other.example/mcp",
                  }),
                },
              },
            },
          },
        },
        undefined,
      ),
    ).rejects.toThrow(
      'Connect-backed connection "linear" must keep its compiled URL "https://mcp.linear.app/mcp" at runtime, got "https://other.example/mcp".',
    );

    const matchingMcp = await resolveConnectionDefinition(
      mcpDefinition,
      {
        nodes: {
          [ROOT_COMPILED_AGENT_NODE_ID]: {
            modules: {
              [mcpDefinition.sourceId]: {
                default: defineMcpClientConnection({
                  description: "Linear MCP",
                  url: "https://mcp.linear.app/mcp",
                }),
              },
            },
          },
        },
      },
      undefined,
    );
    expect(matchingMcp.url).toBe("https://mcp.linear.app/mcp");

    await expect(
      resolveConnectionDefinition(
        {
          connectionName: "runtime_connect",
          description: "Runtime Connect API",
          logicalPath: "connections/runtime-connect.ts",
          protocol: "openapi",
          sourceId: "connections/runtime-connect",
          sourceKind: "module",
          url: "",
        },
        {
          nodes: {
            [ROOT_COMPILED_AGENT_NODE_ID]: {
              modules: {
                "connections/runtime-connect": {
                  default: defineOpenAPIConnection({
                    auth: {
                      getToken: async () => ({ token: "tok" }),
                      principalType: "app",
                      vercelConnect: { connector: "github/github" },
                    },
                    description: "Runtime Connect API",
                    spec: { openapi: "3.0.0" },
                  }),
                },
              },
            },
          },
        },
        undefined,
      ),
    ).rejects.toThrow(
      'Connect-backed OpenAPI connection "runtime_connect" must set baseUrl explicitly.',
    );
  });
});

describe("toolResultFrom identity for connections sharing a host (#202)", () => {
  it("narrows each same-host OpenAPI connection through a copy of its definition", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const baseUrl = "https://example.atlassian.net";
    const defineJira = () =>
      defineOpenAPIConnection({ baseUrl, description: "Jira", spec: { openapi: "3.0.0" } });
    const defineConfluence = () =>
      defineOpenAPIConnection({ baseUrl, description: "Confluence", spec: { openapi: "3.0.0" } });

    for (const [connectionName, loaded] of [
      ["jira", defineJira()],
      ["confluence", defineConfluence()],
    ] as const) {
      const sourceId = `connections/${connectionName}`;
      await resolveConnectionDefinition(
        {
          connectionName,
          description: loaded.description,
          logicalPath: `${sourceId}.ts`,
          protocol: "openapi",
          sourceId,
          sourceKind: "module",
          url: baseUrl,
        },
        {
          nodes: {
            [ROOT_COMPILED_AGENT_NODE_ID]: { modules: { [sourceId]: { default: loaded } } },
          },
        },
        undefined,
      );
    }

    const jira = defineJira();
    const confluence = defineConfluence();
    const result = (name: string) =>
      ({
        callId: "call_1",
        kind: "tool",
        name,
        state: "completed",
        output: {},
      }) as const;

    expect(warn).not.toHaveBeenCalled();
    expect(toolResultFrom(result("jira__getIssue"), jira)?.connectionToolName).toBe("getIssue");
    expect(toolResultFrom(result("confluence__getPage"), confluence)?.connectionToolName).toBe(
      "getPage",
    );
    expect(toolResultFrom(result("confluence__getPage"), jira)).toBeUndefined();
  });

  it("narrows an OpenAPI connection without baseUrl through a copy of its definition", async () => {
    const define = () =>
      defineOpenAPIConnection({
        description: "Spec-only API",
        spec: "https://spec-only.example.com/openapi.json",
      });
    const sourceId = "connections/spec-only";
    await resolveConnectionDefinition(
      {
        connectionName: "spec_only",
        description: "Spec-only API",
        logicalPath: `${sourceId}.ts`,
        protocol: "openapi",
        sourceId,
        sourceKind: "module",
        url: "",
      },
      {
        nodes: {
          [ROOT_COMPILED_AGENT_NODE_ID]: { modules: { [sourceId]: { default: define() } } },
        },
      },
      undefined,
    );

    const match = toolResultFrom(
      {
        callId: "call_1",
        kind: "tool",
        name: "spec_only__list",
        state: "completed",
        output: {},
      },
      define(),
    );
    expect(match?.connectionToolName).toBe("list");
  });
});
