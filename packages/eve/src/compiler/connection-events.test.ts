import { expect, it, vi } from "vitest";
import { z } from "zod";
import { compileConnectionValue } from "#compiler/normalize-connection.js";
import {
  normalizeMcpClientConnectionDefinition,
  normalizeOpenApiConnectionDefinition,
} from "#internal/authored-definition/connection.js";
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

it("compiles experimental.webhooks with local subscriptions on OpenAPI and MCP connections", () => {
  const jira = defineOpenAPIConnection({
    spec: { openapi: "3.0.0", info: { title: "Jira", version: "1" }, paths: {} },
    baseUrl: "https://api.atlassian.com/ex/jira/123",
    description: "Jira issues",
    experimental: {
      webhooks: {
        methods: ["POST", "GET", "POST"],
        verify: () => ({ ok: false }),
        handle: () => {},
        subscriptions: {
          catalog: [
            {
              name: "jira:issue_updated",
              description: "An issue changed.",
              inputSchema: z.strictObject({ project: z.string() }),
            },
          ],
          onEvent: ({ event }) => `Updated ${event.id}`,
        },
      },
    },
  });
  const compiled = compileConnectionValue(
    {
      connectionName: "jira",
      sourceId: "jira",
      sourceKind: "module",
      logicalPath: "connections/jira.ts",
    },
    jira,
  );
  expect(compiled.kind).toBe("connection");
  if (compiled.kind === "connection") {
    expect(compiled.definition.experimental_webhooks).toEqual({
      hasSubscriptions: true,
      methods: ["POST", "GET"],
    });
  }
});

it("rejects mixed experimental.events + experimental.webhooks and dynamic webhooks", () => {
  expect(() =>
    normalizeMcpClientConnectionDefinition(
      {
        ...definition,
        experimental: {
          events: { onEvent: () => {} },
          webhooks: { verify: () => ({ ok: false }), handle: () => {} },
        },
      },
      "issues",
    ),
  ).toThrow('cannot set both "experimental.events" and "experimental.webhooks"');

  expect(() =>
    normalizeOpenApiConnectionDefinition(
      {
        spec: { openapi: "3.0.0", info: { title: "X", version: "1" }, paths: {} },
        description: "X",
        experimental: {
          webhooks: { methods: ["DELETE"], verify: () => ({ ok: false }), handle: () => {} },
        },
      },
      "x",
    ),
  ).toThrow('only accepts "POST" and "GET"');

  const dynamicOpenApi = defineOpenAPIConnection({
    spec: { openapi: "3.0.0", info: { title: "X", version: "1" }, paths: {} },
    description: "X",
    experimental: {
      webhooks: { verify: () => ({ ok: false }), handle: () => {} },
    },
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

it("compiles trigger: 'connect' with static Connect auth and rejects missing Connect auth or mixed verify", () => {
  const connectAuth = {
    getToken: async () => ({ token: "tok" }),
    vercelConnect: { connector: "jira/ops" },
  };
  const jira = defineOpenAPIConnection({
    spec: { openapi: "3.0.0", info: { title: "Jira", version: "1" }, paths: {} },
    baseUrl: "https://api.atlassian.com/ex/jira/123",
    description: "Jira issues",
    auth: connectAuth,
    experimental: {
      webhooks: {
        trigger: "connect",
        parse: () => ({ ok: false }),
        handle: () => {},
      },
    },
  });
  const compiled = compileConnectionValue(
    {
      connectionName: "jira",
      sourceId: "jira",
      sourceKind: "module",
      logicalPath: "connections/jira.ts",
    },
    jira,
  );
  expect(compiled.kind).toBe("connection");
  if (compiled.kind === "connection") {
    expect(compiled.definition.experimental_webhooks).toEqual({
      methods: ["POST"],
      trigger: "connect",
    });
  }

  expect(() =>
    normalizeOpenApiConnectionDefinition(
      {
        spec: { openapi: "3.0.0", info: { title: "Jira", version: "1" }, paths: {} },
        description: "Jira issues",
        experimental: {
          webhooks: { trigger: "connect", parse: () => ({ ok: false }), handle: () => {} },
        },
      },
      "jira",
    ),
  ).toThrow("requires a static Connect auth provider");

  expect(() =>
    normalizeOpenApiConnectionDefinition(
      {
        spec: { openapi: "3.0.0", info: { title: "Jira", version: "1" }, paths: {} },
        description: "Jira issues",
        auth: connectAuth,
        experimental: {
          webhooks: {
            trigger: "connect",
            verify: () => ({ ok: false }),
            parse: () => ({ ok: false }),
            handle: () => {},
          },
        },
      },
      "jira",
    ),
  ).toThrow("cannot set both");
});
