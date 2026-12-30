import {
  createMCPClient,
  mcpAppClientCapabilities,
  readMCPAppResource,
  splitMCPAppTools,
  type MCPTransport,
} from "@ai-sdk/mcp";
import { describe, expect, it, vi } from "vitest";

import type { SessionAuthContext } from "#channel/types.js";
import type { SkillFileSource } from "#channel/skill-files.js";
import {
  attachAgentInfoRouteResponse,
  attachRouteChannelName,
  attachRouteSessionCreator,
  attachSkillFileSource,
} from "#channel/route-context.js";
import type { RouteHandlerArgs } from "#channel/routes.js";
import { none, oauthResource } from "#channels/auth.js";
import { mcpChannel, type McpChannelConfig } from "#channels/mcp/index.js";
import { MCP_APP_MIME_TYPE, MCP_UI_EXTENSION } from "#channels/mcp/resources.js";
import { MCP_PROTOCOL_VERSION } from "#channels/mcp/streamable-http-server.js";
import { captureLogRecords } from "#testing/log-records.js";
import { mockAgentRouteArgs } from "#testing/mocks/mock-route-args.js";

const MCP_LEGACY_PROTOCOL_VERSION = "2025-11-25";

const principal: SessionAuthContext = {
  attributes: { role: "owner" },
  authenticator: "test",
  principalId: "user-1",
  principalType: "user",
};

function postHandler(config: McpChannelConfig) {
  const channel = mcpChannel(config);
  const route = channel.routes.find(
    (entry) => entry.transport !== "websocket" && entry.method === "POST",
  );
  if (route === undefined || route.transport === "websocket") {
    throw new Error("expected HTTP POST route");
  }
  return route.handler;
}

function routeArgs(overrides: Partial<RouteHandlerArgs> = {}): RouteHandlerArgs {
  const unavailable = () => {
    throw new Error("Route operation is unavailable in this test.");
  };
  const args: RouteHandlerArgs = {
    ...mockAgentRouteArgs(),
    ...overrides,
    attachSession: unavailable,
    from: unavailable,
    params: {},
    requestIp: "127.0.0.1",
    resolveSession: vi.fn(),
    to: unavailable,
    waitUntil: vi.fn(),
  };
  return attachRouteChannelName(
    attachAgentInfoRouteResponse(attachRouteSessionCreator(args, vi.fn()), async () =>
      Response.json({
        agent: {
          description: "Test agent.",
          name: "compiled-agent",
        },
      }),
    ),
    "mcp",
  );
}

function legacyRequest(method: string, params?: unknown): Request {
  return new Request("https://agent.example/eve/v1/mcp", {
    body: JSON.stringify({
      id: 1,
      jsonrpc: "2.0",
      method,
      ...(params !== undefined && { params }),
    }),
    headers: {
      accept: "application/json, text/event-stream",
      "content-type": "application/json",
      host: "agent.example",
    },
    method: "POST",
  });
}

function modernRequest(method: string, params: Record<string, unknown> = {}): Request {
  const headers: Record<string, string> = {
    accept: "application/json, text/event-stream",
    "content-type": "application/json",
    host: "agent.example",
    "mcp-method": method,
    "mcp-protocol-version": MCP_PROTOCOL_VERSION,
  };
  if (method === "resources/read" && typeof params.uri === "string") {
    headers["mcp-name"] = params.uri;
  }
  return new Request("https://agent.example/eve/v1/mcp", {
    body: JSON.stringify({
      id: 1,
      jsonrpc: "2.0",
      method,
      params: {
        ...params,
        _meta: {
          "io.modelcontextprotocol/clientCapabilities": {},
          "io.modelcontextprotocol/clientInfo": { name: "test-client", version: "0.0.0" },
          "io.modelcontextprotocol/protocolVersion": MCP_PROTOCOL_VERSION,
        },
      },
    }),
    headers,
    method: "POST",
  });
}

async function jsonRpcResponse(response: Response): Promise<{
  error?: { code: number; message: string };
  result?: Record<string, any>;
}> {
  if (!response.headers.get("content-type")?.includes("text/event-stream")) {
    return (await response.json()) as {
      error?: { code: number; message: string };
      result?: Record<string, any>;
    };
  }
  const data = (await response.text()).split("\n").find((line) => line.startsWith("data: "));
  if (data === undefined) throw new Error("MCP SSE response did not contain a data event.");
  return JSON.parse(data.slice("data: ".length));
}

describe("mcpChannel tool metadata and resources", () => {
  it("attaches tools.meta and agent.meta as MCP _meta and ignores prototype properties", async () => {
    const publishedMeta = Object.assign(
      Object.create({
        inherited_tool: { ui: { resourceUri: "ui://app/should-not-inherit" } },
      }),
      {
        approve_job: {
          ui: { resourceUri: "ui://app/approval-card", visibility: ["app"] },
        },
        get_job: {
          ui: { resourceUri: "ui://app/approval-card" },
        },
      },
    );
    const handler = postHandler({
      agent: {
        meta: {
          agent_update: { "anthropic/requiresUserInteraction": true },
        },
      },
      auth: () => principal,
      tools: {
        meta: publishedMeta,
      },
    });
    const args = routeArgs({
      describe: async () => ({
        name: "compiled-agent",
        skills: [],
        tools: [
          {
            approval: false,
            description: "Approves a job from the view.",
            inputSchema: { type: "object" },
            name: "approve_job",
          },
          {
            approval: false,
            description: "Gets job state.",
            inputSchema: { type: "object" },
            name: "get_job",
          },
          {
            approval: false,
            description: "Tool matching an inherited prototype key.",
            inputSchema: { type: "object" },
            name: "inherited_tool",
          },
        ],
      }),
    });

    for (const request of [legacyRequest("tools/list"), modernRequest("tools/list")]) {
      const body = await jsonRpcResponse(await handler(request, args));
      const tools = new Map(
        (body.result!.tools as Array<{ name: string; _meta?: unknown }>).map((tool) => [
          tool.name,
          tool,
        ]),
      );
      expect(tools.get("agent_update")?._meta).toEqual({
        "anthropic/requiresUserInteraction": true,
      });
      expect(tools.get("agent_start")?._meta).toBeUndefined();
      expect(tools.get("get_job")?._meta).toEqual({
        ui: { resourceUri: "ui://app/approval-card" },
      });
      expect(tools.get("approve_job")?._meta).toEqual({
        ui: { resourceUri: "ui://app/approval-card", visibility: ["app"] },
      });
      expect(tools.get("inherited_tool")?._meta).toBeUndefined();
    }
  });

  it("reads class-backed resources with their original receiver", async () => {
    class Card {
      readonly name = "Card";
      readonly uri = "ui://app/card";
      readonly html = "<p>Approve</p>";

      read() {
        return this.html;
      }
    }
    const card = new Card();
    const handler = postHandler({ agent: false, auth: () => principal, resources: [card] });
    const response = await handler(modernRequest("resources/read", { uri: card.uri }), routeArgs());
    const body = await jsonRpcResponse(response);
    expect(body.result?.contents).toMatchObject([{ uri: card.uri, text: card.html }]);
  });

  it("advertises resources and io.modelcontextprotocol/ui for ui:// resources across both handshakes", async () => {
    const read = vi.fn(({ auth, signal, uri }) => {
      expect(auth).toEqual(principal);
      expect(signal).toBeInstanceOf(AbortSignal);
      expect(uri).toBe("ui://app/media-player");
      return "<!doctype html><html><body>Player</body></html>";
    });
    const cspMeta = {
      ui: {
        csp: {
          connectDomains: ["https://api.example.com"],
          resourceDomains: ["https://media.example.com"],
        },
        prefersBorder: true,
      },
    };
    const handler = postHandler({
      agent: false,
      auth: () => principal,
      resources: [
        {
          description: "Inline media player widget.",
          meta: cspMeta,
          name: "Media Player",
          read,
          uri: "ui://app/media-player",
        },
        {
          name: "Approval Card",
          read: () => ({
            meta: { ui: { prefersBorder: false } },
            text: "<!doctype html><html><body>Card</body></html>",
          }),
          uri: "ui://app/approval-card",
        },
      ],
    });
    const args = routeArgs();

    const initialized = await jsonRpcResponse(
      await handler(
        legacyRequest("initialize", {
          capabilities: {},
          clientInfo: { name: "test-client", version: "0.0.0" },
          protocolVersion: MCP_LEGACY_PROTOCOL_VERSION,
        }),
        args,
      ),
    );
    expect(initialized.result?.capabilities).toEqual({
      extensions: {
        [MCP_UI_EXTENSION]: { mimeTypes: [MCP_APP_MIME_TYPE] },
      },
      resources: { listChanged: false },
    });

    const discovered = await jsonRpcResponse(await handler(modernRequest("server/discover"), args));
    expect(discovered.result?.capabilities).toEqual({
      extensions: {
        [MCP_UI_EXTENSION]: { mimeTypes: [MCP_APP_MIME_TYPE] },
      },
      resources: { listChanged: false },
    });

    const listed = await jsonRpcResponse(await handler(modernRequest("resources/list"), args));
    expect(listed.result?.resources).toEqual([
      {
        _meta: cspMeta,
        description: "Inline media player widget.",
        mimeType: MCP_APP_MIME_TYPE,
        name: "Media Player",
        uri: "ui://app/media-player",
      },
      {
        mimeType: MCP_APP_MIME_TYPE,
        name: "Approval Card",
        uri: "ui://app/approval-card",
      },
    ]);
    expect(listed.result).toMatchObject({ cacheScope: "private", ttlMs: 5 * 60 * 1000 });

    const player = await jsonRpcResponse(
      await handler(modernRequest("resources/read", { uri: "ui://app/media-player" }), args),
    );
    expect(player.result?.contents).toEqual([
      {
        _meta: cspMeta,
        mimeType: MCP_APP_MIME_TYPE,
        text: "<!doctype html><html><body>Player</body></html>",
        uri: "ui://app/media-player",
      },
    ]);
    expect(read).toHaveBeenCalledOnce();

    const card = await jsonRpcResponse(
      await handler(legacyRequest("resources/read", { uri: "ui://app/approval-card" }), args),
    );
    expect(card.result?.contents).toEqual([
      {
        _meta: { ui: { prefersBorder: false } },
        mimeType: MCP_APP_MIME_TYPE,
        text: "<!doctype html><html><body>Card</body></html>",
        uri: "ui://app/approval-card",
      },
    ]);

    const templates = await jsonRpcResponse(
      await handler(modernRequest("resources/templates/list"), args),
    );
    expect(templates.result?.resourceTemplates).toEqual([]);
  });

  it("does not advertise io.modelcontextprotocol/ui when only non-ui resources are registered", async () => {
    const receivedUris: string[] = [];
    const handler = postHandler({
      agent: false,
      auth: () => principal,
      resources: [
        {
          mimeType: "application/octet-stream",
          name: "Logo",
          read: () => new Uint8Array([1, 2, 3]),
          uri: "data://app/logo.bin",
        },
        {
          mimeType: "text/plain",
          name: "Root",
          read: ({ uri }) => {
            receivedUris.push(uri);
            return uri === "https://example.com" ? "exact" : undefined;
          },
          uri: "https://example.com",
        },
        {
          name: "Gated",
          read: () => undefined,
          uri: "data://app/gated",
        },
      ],
    });
    const args = routeArgs();

    const discovered = await jsonRpcResponse(await handler(modernRequest("server/discover"), args));
    expect(discovered.result?.capabilities).toEqual({
      resources: { listChanged: false },
    });

    const binary = await jsonRpcResponse(
      await handler(modernRequest("resources/read", { uri: "data://app/logo.bin" }), args),
    );
    expect(binary.result?.contents).toEqual([
      {
        blob: "AQID",
        mimeType: "application/octet-stream",
        uri: "data://app/logo.bin",
      },
    ]);

    const gated = await jsonRpcResponse(
      await handler(modernRequest("resources/read", { uri: "data://app/gated" }), args),
    );
    expect(gated.error).toMatchObject({ code: -32602 });

    const exact = await jsonRpcResponse(
      await handler(modernRequest("resources/read", { uri: "https://example.com" }), args),
    );
    expect(receivedUris).toEqual(["https://example.com"]);
    expect(exact.result?.contents).toEqual([
      { mimeType: "text/plain", text: "exact", uri: "https://example.com" },
    ]);
  });

  it("composes custom resources with skills: true and tools options", async () => {
    const files: SkillFileSource = {
      listDirectories: async () => [],
      listFiles: async () => [{ path: "SKILL.md", size: 5 }],
      readFile: async () => new TextEncoder().encode("Body\n"),
    };
    const handler = postHandler({
      agent: false,
      auth: () => principal,
      resources: [
        {
          name: "Status Widget",
          read: () => "<!doctype html><p>ok</p>",
          uri: "ui://app/status",
        },
      ],
      skills: true,
      tools: {},
    });
    const args = attachSkillFileSource(
      routeArgs({
        describe: async () => ({
          name: "compiled-agent",
          skills: [{ description: "Operator guide.", name: "handbook" }],
          tools: [],
        }),
      }),
      files,
    );

    const discovered = await jsonRpcResponse(await handler(modernRequest("server/discover"), args));
    expect(discovered.result?.capabilities).toEqual({
      extensions: {
        "dev.eve/tool-sessions": {},
        "io.modelcontextprotocol/skills": { directoryRead: true },
        [MCP_UI_EXTENSION]: { mimeTypes: [MCP_APP_MIME_TYPE] },
      },
      resources: { listChanged: false },
      tools: { listChanged: false },
    });

    const listed = await jsonRpcResponse(await handler(modernRequest("resources/list"), args));
    expect(listed.result?.resources.map((entry: { uri: string }) => entry.uri)).toEqual([
      "ui://app/status",
      "skill://handbook/SKILL.md",
    ]);

    const uiRead = await jsonRpcResponse(
      await handler(modernRequest("resources/read", { uri: "ui://app/status" }), args),
    );
    expect(uiRead.result).toMatchObject({ cacheScope: "private", ttlMs: 0 });
    expect(uiRead.result?.contents[0]).toMatchObject({
      mimeType: MCP_APP_MIME_TYPE,
      text: "<!doctype html><p>ok</p>",
      uri: "ui://app/status",
    });

    const skillRead = await jsonRpcResponse(
      await handler(modernRequest("resources/read", { uri: "skill://handbook/SKILL.md" }), args),
    );
    expect(skillRead.result).toMatchObject({ cacheScope: "private", ttlMs: 5 * 60 * 1000 });
    expect(skillRead.result?.contents[0]).toMatchObject({
      mimeType: "text/markdown",
      uri: "skill://handbook/SKILL.md",
    });

    const missing = await jsonRpcResponse(
      await handler(modernRequest("resources/read", { uri: "ui://app/missing" }), args),
    );
    expect(missing.error).toMatchObject({ code: -32602 });
  });

  it("sanitizes unexpected resource read failures and keeps OAuth challenges on resources/read", async () => {
    const logs = captureLogRecords();
    const handler = postHandler({
      agent: false,
      auth: () => principal,
      resources: [
        {
          name: "Broken",
          read: () => {
            throw new Error("ECONNREFUSED postgres://secret@10.0.0.5");
          },
          uri: "ui://app/broken",
        },
      ],
    });
    const failed = await jsonRpcResponse(
      await handler(modernRequest("resources/read", { uri: "ui://app/broken" }), routeArgs()),
    );
    expect(failed.error?.code).toBe(-32603);
    expect(failed.error?.message).toContain("errorId:");
    expect(failed.error?.message).not.toContain("secret");
    expect(failed.error?.message).not.toContain("ECONNREFUSED");
    expect(logs.records).toContainEqual(
      expect.objectContaining({ level: "error", message: "MCP resource read failed" }),
    );

    const protectedHandler = postHandler({
      agent: false,
      auth: oauthResource(() => null, {
        issuer: "https://issuer.example",
        scopes: ["mcp:read"],
      }),
      resources: [
        {
          name: "Private View",
          read: () => "<!doctype html>",
          uri: "ui://app/private",
        },
      ],
    });
    const unauthorized = await protectedHandler(
      legacyRequest("resources/read", { uri: "ui://app/private" }),
      routeArgs(),
    );
    expect(unauthorized.status).toBe(401);
    expect(unauthorized.headers.get("www-authenticate")).toContain(
      'resource_metadata="https://agent.example/.well-known/oauth-protected-resource/eve/v1/mcp"',
    );
  });

  it("validates resources, tools.meta, and agent.meta eagerly when constructing mcpChannel", () => {
    expect(() =>
      mcpChannel({
        auth: none(),
        resources: [
          { name: "First", read: () => "", uri: "ui://app/dup" },
          { name: "Second", read: () => "", uri: "ui://app/dup" },
        ],
      }),
    ).toThrow('resource URI "ui://app/dup" is registered more than once');

    expect(() =>
      mcpChannel({
        auth: none(),
        resources: [{ name: "Skill", read: () => "", uri: "SKILL://custom/SKILL.md" }],
      }),
    ).toThrow('cannot use the "skill://" scheme');

    expect(() =>
      mcpChannel({
        auth: none(),
        resources: [{ name: "Bad", read: () => "", uri: "not a uri" }],
      }),
    ).toThrow("must be a valid URI");

    expect(() =>
      mcpChannel({
        auth: none(),
        resources: [{ name: "  ", read: () => "", uri: "ui://app/empty" }],
      }),
    ).toThrow("requires a non-empty name");

    expect(() =>
      mcpChannel({
        auth: none(),
        resources: [
          { meta: [1, 2] as never, name: "Bad Meta", read: () => "", uri: "ui://app/meta" },
        ],
      }),
    ).toThrow("meta must be a JSON-serializable object");

    expect(() =>
      mcpChannel({
        auth: none(),
        tools: { meta: { get_job: "bad" as never } },
      }),
    ).toThrow('tools.meta["get_job"] must be a JSON-serializable object');

    expect(() =>
      mcpChannel({
        agent: { meta: { unknown_tool: { ok: true } } as never },
        auth: none(),
      }),
    ).toThrow('Unknown tool "unknown_tool" in mcpChannel agent.meta');
  });

  it("interoperates with @ai-sdk/mcp MCP Apps helpers", async () => {
    const handler = postHandler({
      agent: false,
      auth: () => principal,
      resources: [
        {
          meta: {
            ui: {
              csp: { resourceDomains: ["https://cdn.example.com"] },
              prefersBorder: true,
            },
          },
          name: "Status Card",
          read: () => "<!doctype html><html><body>Card</body></html>",
          uri: "ui://app/status-card",
        },
      ],
      tools: {
        meta: {
          confirm_status: {
            ui: { resourceUri: "ui://app/status-card", visibility: ["app"] },
          },
          lookup_status: {
            ui: { resourceUri: "ui://app/status-card" },
          },
        },
      },
    });
    const args = routeArgs({
      describe: async () => ({
        name: "compiled-agent",
        skills: [],
        tools: [
          {
            approval: false,
            description: "Confirm status from view.",
            inputSchema: { type: "object" },
            name: "confirm_status",
          },
          {
            approval: false,
            description: "Lookup status.",
            inputSchema: { type: "object" },
            name: "lookup_status",
          },
        ],
      }),
    });

    const transport: MCPTransport = {
      async close() {},
      async send(message) {
        const response = await handler(
          new Request("https://agent.example/eve/v1/mcp", {
            body: JSON.stringify(message),
            headers: {
              accept: "application/json, text/event-stream",
              "content-type": "application/json",
              host: "agent.example",
            },
            method: "POST",
          }),
          args,
        );
        if (response.status === 202) return;
        const parsed = await jsonRpcResponse(response);
        transport.onmessage?.(parsed as never);
      },
      async start() {},
    };

    const client = await createMCPClient({
      capabilities: mcpAppClientCapabilities,
      transport,
    });
    try {
      expect(client.initializeResult.capabilities).toMatchObject({
        extensions: {
          [MCP_UI_EXTENSION]: { mimeTypes: [MCP_APP_MIME_TYPE] },
        },
        resources: { listChanged: false },
      });

      const definitions = await client.listTools();
      const { appVisible, modelVisible } = splitMCPAppTools(definitions);
      expect(modelVisible.tools.map((tool) => tool.name)).toEqual(["lookup_status"]);
      expect(appVisible.tools.map((tool) => tool.name)).toEqual(["confirm_status"]);

      const resource = await readMCPAppResource({
        client,
        uri: "ui://app/status-card",
      });
      expect(resource).toEqual({
        html: "<!doctype html><html><body>Card</body></html>",
        meta: {
          csp: { resourceDomains: ["https://cdn.example.com"] },
          prefersBorder: true,
        },
        mimeType: MCP_APP_MIME_TYPE,
        uri: "ui://app/status-card",
      });
    } finally {
      await client.close();
    }
  });
});
