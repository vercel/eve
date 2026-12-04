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
import {
  resolveConnectionDefinition,
  resolveDynamicConnectionValue,
} from "#runtime/resolve-connection.js";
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

  it("resolves an MCP connection's listingTimeoutMs, and rejects one out of range", async () => {
    const definition: CompiledConnectionDefinition = {
      connectionName: "slow",
      description: "Slow server",
      logicalPath: "connections/slow.ts",
      protocol: "mcp",
      sourceId: "connections/slow",
      sourceKind: "module",
      url: "https://slow.example.com/mcp",
    };
    const moduleMap = (listingTimeoutMs: number): CompiledModuleMap => ({
      nodes: {
        [ROOT_COMPILED_AGENT_NODE_ID]: {
          modules: {
            [definition.sourceId]: {
              default: {
                description: definition.description,
                listingTimeoutMs,
                url: definition.url,
              },
            },
          },
        },
      },
    });

    const resolved = await resolveConnectionDefinition(definition, moduleMap(30_000), undefined);
    expect(resolved.listingTimeoutMs).toBe(30_000);
    await expect(
      resolveConnectionDefinition(definition, moduleMap(600_000), undefined),
    ).rejects.toThrow('"listingTimeoutMs" must be a positive integer of at most 120000.');
  });

  it("keeps a dynamic MCP connection's listingTimeoutMs", () => {
    const resolved = resolveDynamicConnectionValue(
      defineMcpClientConnection({
        description: "Slow server",
        listingTimeoutMs: 45_000,
        url: "https://slow.example.com/mcp",
      }),
      {
        connectionName: "slow",
        logicalPath: "connections/slow.ts",
        sourceId: "connections/slow",
        sourceKind: "module",
      },
    );
    expect(resolved.listingTimeoutMs).toBe(45_000);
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
