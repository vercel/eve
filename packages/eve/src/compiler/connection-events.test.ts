import { expect, it, vi } from "vitest";
import {
  normalizeMcpClientConnectionDefinition,
  normalizeOpenApiConnectionDefinition,
} from "#internal/authored-definition/connection.js";
import { compileConnectionValue } from "#compiler/normalize-connection.js";
import { normalizeAuthorizationSpec } from "#shared/validate-authorization.js";
import { extractVercelConnectMetadata } from "#shared/vercel-connect-metadata.js";
import { resolveDynamicConnectionValue } from "#runtime/resolve-connection.js";
import { defineMcpClientConnection } from "#public/definitions/connections/mcp.js";
import { defineOpenAPIConnection } from "#public/definitions/connections/openapi.js";

const backend = { createAdapter: vi.fn(), verify: vi.fn() };
const auth = {
  getToken: async () => ({ token: "credential" }),
  vercelConnect: {
    connector: "oauth/issues",
    experimental_events: backend,
  },
};
const definition = { auth, description: "Issue events", url: "https://issues.example/mcp" };

it("preserves the runtime bridge through repeated auth normalization but excludes it from build metadata", () => {
  const normalized = normalizeAuthorizationSpec(normalizeAuthorizationSpec(auth, "test"), "test");
  expect(normalized.vercelConnect?.experimental_events).toBe(backend);
  expect(extractVercelConnectMetadata(normalized.vercelConnect)).toEqual({
    connector: "oauth/issues",
  });
  expect(backend.createAdapter).not.toHaveBeenCalled();
});

it.each([
  { experimental: { events: true } },
  { experimental: { events: {} } },
  { experimental: { events: { onEvent() {}, onGap: true } } },
  { auth: { getToken: auth.getToken }, experimental: { events: { onEvent() {} } } },
  { auth: () => auth, experimental: { events: { onEvent() {} } } },
])(
  "rejects event configurations without callbacks and a static events-capable provider: %j",
  (override) => {
    expect(() =>
      normalizeMcpClientConnectionDefinition({ ...definition, ...override }, "issues"),
    ).toThrow();
  },
);

it("accepts separate event/lifecycle callbacks without invoking them or allocating a subscription", () => {
  const onEvent = vi.fn();
  const callbacks = { onEvent, onGap: vi.fn(), onTerminated: vi.fn() };
  const normalized = normalizeMcpClientConnectionDefinition(
    { ...definition, experimental: { events: callbacks } },
    "issues",
  );
  expect(normalized.experimental?.events).toEqual(callbacks);
  expect(onEvent).not.toHaveBeenCalled();
  expect(backend.createAdapter).not.toHaveBeenCalled();
  expect(
    normalizeMcpClientConnectionDefinition(definition, "issues").experimental?.events,
  ).toBeUndefined();
});

it("rejects events on dynamic connections whose receiver cannot be mounted at build time", () => {
  const value = defineMcpClientConnection({
    ...definition,
    instanceKey: "issues",
    experimental: { events: { onEvent() {} } },
  });
  expect(() =>
    resolveDynamicConnectionValue(value, {
      connectionName: "issues",
      sourceId: "issues",
      sourceKind: "module",
      logicalPath: "connections/issues.ts",
    }),
  ).toThrow("statically authored");
});

it("compiles static webhook events on OpenAPI and MCP connections with normalized methods", () => {
  const staticEvents = {
    methods: ["POST", "GET", "POST"] as const,
    verify: () => ({ ok: false as const }),
    onEvent: () => {},
  };
  const openApi = defineOpenAPIConnection({
    spec: { openapi: "3.0.0", info: { title: "Jira", version: "1" }, paths: {} },
    baseUrl: "https://api.atlassian.com/ex/jira/123",
    description: "Jira issues",
    events: staticEvents,
  });
  const compiledOpenApi = compileConnectionValue(
    {
      connectionName: "jira",
      sourceId: "jira",
      sourceKind: "module",
      logicalPath: "connections/jira.ts",
    },
    openApi,
  );
  expect(compiledOpenApi.kind).toBe("connection");
  if (compiledOpenApi.kind === "connection") {
    expect(compiledOpenApi.definition.static_events).toEqual({ methods: ["POST", "GET"] });
  }

  const mcp = defineMcpClientConnection({
    description: "Billing MCP",
    url: "https://billing.example/mcp",
    events: { verify: () => ({ ok: false as const }), onEvent: () => {} },
  });
  const compiledMcp = compileConnectionValue(
    {
      connectionName: "billing",
      sourceId: "billing",
      sourceKind: "module",
      logicalPath: "connections/billing.ts",
    },
    mcp,
  );
  expect(compiledMcp.kind).toBe("connection");
  if (compiledMcp.kind === "connection") {
    expect(compiledMcp.definition.static_events).toEqual({ methods: ["POST"] });
    expect(compiledMcp.definition.experimental_events).toBeUndefined();
  }
});

it("rejects invalid static events, mixed static+managed events, and dynamic static events", () => {
  expect(() =>
    normalizeMcpClientConnectionDefinition(
      {
        ...definition,
        events: { verify: () => ({ ok: false }), onEvent: () => {} },
        experimental: { events: { onEvent: () => {} } },
      },
      "issues",
    ),
  ).toThrow('cannot set both "events" and "experimental.events"');

  expect(() =>
    normalizeOpenApiConnectionDefinition(
      {
        spec: { openapi: "3.0.0", info: { title: "X", version: "1" }, paths: {} },
        description: "X",
        events: { methods: ["DELETE"], verify: () => ({ ok: false }), onEvent: () => {} },
      },
      "x",
    ),
  ).toThrow('only accepts "POST" and "GET"');

  const dynamicOpenApi = defineOpenAPIConnection({
    spec: { openapi: "3.0.0", info: { title: "X", version: "1" }, paths: {} },
    description: "X",
    events: { verify: () => ({ ok: false }), onEvent: () => {} },
  });
  expect(() =>
    resolveDynamicConnectionValue(dynamicOpenApi, {
      connectionName: "x",
      sourceId: "x",
      sourceKind: "module",
      logicalPath: "connections/x.ts",
    }),
  ).toThrow("statically authored");
});
