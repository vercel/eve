import { context as otelContext, trace as otelTrace } from "@opentelemetry/api";
import { AsyncLocalStorageContextManager } from "@opentelemetry/context-async-hooks";
import { describe, expect, it, vi } from "vitest";

import { deriveToolSessionId } from "#execution/tool-session/id.js";
import type { AgentDescription, AgentToolDescription } from "#channel/agent-description.js";
import type { InvokeToolFn, InvokeToolResult } from "#channel/invoke-tool.js";
import type { SessionAuthContext } from "#channel/types.js";
import type { RouteHandlerArgs } from "#channel/routes.js";
import type { SkillFileSource } from "#channel/skill-files.js";
import {
  attachAgentInfoRouteResponse,
  attachRouteChannelName,
  attachRouteSessionCreator,
  attachSkillFileSource,
} from "#channel/route-context.js";
import { MCP_PROTOCOL_VERSION } from "#channels/mcp/streamable-http-server.js";
import { ForbiddenError, none, oauthResource, withAuthChallenges } from "#channels/auth.js";
import {
  mcpChannel,
  type McpChannelConfig,
  type McpInstructionsContext,
  type McpToolsFilter,
} from "#channels/mcp/index.js";
import { captureLogRecords } from "#testing/log-records.js";
import { mockAgentRouteArgs } from "#testing/mocks/mock-route-args.js";
import type { ToolModelOutput } from "#tools/model-output.js";

const MCP_LEGACY_PROTOCOL_VERSION = "2025-11-25";
const handshakes = ["initialize", "server/discover"] as const;

const principal: SessionAuthContext = {
  attributes: {},
  authenticator: "test",
  principalId: "user-1",
  principalType: "user",
};

describe("mcpChannel", () => {
  it("fails closed when auth is omitted", () => {
    expect(() => mcpChannel({} as never)).toThrow(
      "mcpChannel requires auth. Use none() for explicit public access.",
    );
  });

  it("publishes task-mode durable invocation compatibility tools", async () => {
    const channel = mcpChannel({ auth: none() });
    expect(channel.routes.map((route) => `${route.method} ${route.path}`)).toEqual([
      "GET /eve/v1/mcp",
      "POST /eve/v1/mcp",
      "DELETE /eve/v1/mcp",
    ]);
    const postRoute = channel.routes[1]!;
    if (postRoute.transport === "websocket") throw new Error("expected HTTP route");

    const initialize = await postRoute.handler(handshakeRequest("initialize"), routeArgs());
    await expect(jsonRpcResponse(initialize)).resolves.toMatchObject({
      result: {
        instructions: expect.stringContaining("pollAfterMs"),
        serverInfo: { name: "compiled-agent" },
      },
    });

    const discovered = await postRoute.handler(handshakeRequest("server/discover"), routeArgs());
    const discovery = (await jsonRpcResponse(discovered)) as {
      result: { instructions: string };
    };
    expect(discovery.result.instructions).toContain("agent_start is not idempotent");
    expect(discovery.result.instructions).toContain("ask the user before starting again");
    expect(discovery.result.instructions).toContain("agent_cancel");
    expect(discovery.result.instructions.length).toBeLessThan(800);

    const tools = await postRoute.handler(
      mcpRequest({ id: 2, jsonrpc: "2.0", method: "tools/list" }),
      routeArgs(),
    );
    const body = (await jsonRpcResponse(tools)) as {
      result: {
        tools: Array<{
          description?: string;
          inputSchema: Record<string, unknown>;
          name: string;
          outputSchema?: Record<string, unknown>;
        }>;
      };
    };
    expect(body.result.tools.map((tool) => tool.name)).toEqual([
      "agent_start",
      "agent_get",
      "agent_update",
      "agent_cancel",
    ]);
    expect(body.result.tools[0]).toMatchObject({
      annotations: {
        destructiveHint: true,
        openWorldHint: true,
      },
      description: expect.stringContaining("Investigates tasks."),
      outputSchema: { type: "object" },
    });
    expect(body.result.tools[0]?.description).toContain("Not idempotent");
    expect(body.result.tools[1]).toMatchObject({
      annotations: {
        idempotentHint: true,
        openWorldHint: false,
        readOnlyHint: true,
      },
      description: expect.stringContaining("pollAfterMs"),
    });
    expect(body.result.tools[2]?.description).toContain("partial batches are rejected");
    expect(body.result.tools[3]?.description).toContain("until status is terminal");
    expect(body.result.tools[3]?.description).not.toContain("until status is cancelled");
    expect(body.result.tools[2]).toMatchObject({
      annotations: {
        idempotentHint: false,
      },
      inputSchema: {
        properties: {
          responses: {
            items: {
              properties: {
                optionId: { type: "string" },
                interactionId: { type: "string" },
                text: { type: "string" },
              },
              required: ["interactionId"],
            },
          },
        },
      },
      outputSchema: {
        oneOf: expect.arrayContaining([
          expect.objectContaining({
            properties: expect.objectContaining({
              interactions: expect.any(Object),
              status: { const: "input_required", type: "string" },
              sessionEnded: { type: "boolean" },
              pollAfterMs: expect.any(Object),
            }),
            required: expect.arrayContaining(["interactions", "sessionEnded"]),
          }),
          expect.objectContaining({
            properties: expect.objectContaining({
              error: expect.any(Object),
              status: { const: "failed", type: "string" },
            }),
            required: expect.arrayContaining(["error"]),
          }),
        ]),
      },
    });
  });

  describe.each(handshakes)("%s instructions", (method) => {
    it.each<{ config: Partial<McpChannelConfig>; expected: string | RegExp | undefined }>([
      { config: { agent: false, tools: true }, expected: "Use the lookup tool." },
      {
        config: { agent: true },
        expected: /^Use the lookup tool\.\n\nEach invocation.*pollAfterMs/,
      },
      { config: { agent: true, instructionsMode: "replace" }, expected: "Use the lookup tool." },
      {
        config: { agent: true, instructions: undefined, instructionsMode: "replace" },
        expected: undefined,
      },
      {
        config: { agent: true, instructions: " \n\t ", instructionsMode: "replace" },
        expected: undefined,
      },
      {
        config: { agent: true, instructions: " \n\t " },
        expected: /^Each invocation.*pollAfterMs/,
      },
      { config: { agent: false, tools: true, instructions: " \n\t " }, expected: undefined },
    ])("composes custom instructions with $config", async ({ config, expected }) => {
      const post = postMcp({ auth: none(), instructions: "  Use the lookup tool. \n", ...config });
      const response = await post(handshakeRequest(method));
      expect(response.status).toBe(200);
      const body = (await jsonRpcResponse(response)) as {
        result: { instructions?: string; ttlMs?: number };
      };
      expect(body.result.instructions).toEqual(
        expected instanceof RegExp ? expect.stringMatching(expected) : expected,
      );
      if (method === "server/discover") {
        expect(body.result.ttlMs).toBe(5 * 60 * 1000);
      }
    });

    it("resolves instructions only for an accepted handshake and uses the route caller", async () => {
      const instructions = vi.fn(
        async ({ auth }: McpInstructionsContext) => ` Guide for ${auth.principalId}. `,
      );
      const channel = mcpChannel({
        agent: false,
        auth: (request) => (request.headers.has("authorization") ? principal : null),
        instructions,
        tools: true,
      });
      const [getRoute, postRoute, deleteRoute] = channel.routes;
      if (
        !getRoute ||
        !postRoute ||
        !deleteRoute ||
        getRoute.transport === "websocket" ||
        postRoute.transport === "websocket" ||
        deleteRoute.transport === "websocket"
      ) {
        throw new Error("expected HTTP routes");
      }
      const args = routeArgs(vi.fn(), {
        describe: async () => ({ name: "compiled-agent", skills: [], tools: [] }),
      });
      const post = (request: Request) => postRoute.handler(request, args);
      const headers = { authorization: "Bearer test" };
      expect((await post(handshakeRequest(method))).status).toBe(401);
      expect(
        (await post(handshakeRequest(method, { ...headers, origin: "https://other.example" })))
          .status,
      ).toBe(403);
      expect(
        (
          await getRoute.handler(
            requestWithHost("https://agent.example/mcp", { headers, method: "GET" }),
            args,
          )
        ).status,
      ).toBe(405);
      expect(
        (
          await deleteRoute.handler(
            requestWithHost("https://agent.example/mcp", { headers, method: "DELETE" }),
            args,
          )
        ).status,
      ).toBe(405);
      expect(
        (
          await post(
            requestWithHost("https://agent.example/mcp", {
              body: "{not-json",
              headers: {
                accept: "application/json, text/event-stream",
                "content-type": "application/json",
                ...headers,
              },
              method: "POST",
            }),
          )
        ).status,
      ).toBe(400);
      expect(
        (
          await post(
            requestWithHost("https://agent.example/mcp", {
              body: "x".repeat(1024 * 1024 + 1),
              headers: {
                accept: "application/json, text/event-stream",
                "content-type": "application/json",
                ...headers,
              },
              method: "POST",
            }),
          )
        ).status,
      ).toBe(413);
      if (method === "server/discover") {
        const missingHeader = mcpRequest(
          {
            id: 1,
            jsonrpc: "2.0",
            method,
            params: {
              _meta: {
                "io.modelcontextprotocol/clientCapabilities": {},
                "io.modelcontextprotocol/clientInfo": { name: "test-client", version: "0.0.0" },
                "io.modelcontextprotocol/protocolVersion": MCP_PROTOCOL_VERSION,
              },
            },
          },
          headers,
        );
        expect((await post(missingHeader)).status).toBe(400);
      }
      const list = await post(mcpRequest({ id: 1, jsonrpc: "2.0", method: "tools/list" }, headers));
      expect(list.status).toBe(200);
      await jsonRpcResponse(list);
      expect(instructions).not.toHaveBeenCalled();

      const request = handshakeRequest(method, headers);
      const response = await post(request);
      expect(response.status).toBe(200);
      await expect(jsonRpcResponse(response)).resolves.toMatchObject({
        result: {
          instructions: "Guide for user-1.",
          ...(method === "server/discover" && { cacheScope: "private", ttlMs: 0 }),
        },
      });
      expect(instructions).toHaveBeenCalledExactlyOnceWith({
        auth: principal,
        signal: request.signal,
      });
    });

    it("handles resolvers returning undefined, whitespace, non-strings, async rejections, and client aborts", async () => {
      for (const returned of [undefined, "  \n\t  "]) {
        const post = postMcp({
          agent: false,
          auth: none(),
          instructions: async () => returned,
          tools: true,
        });
        expect(await readHandshake(post, handshakeRequest(method))).toBeUndefined();
      }

      const invalidLogs = captureLogRecords();
      const nonStringPost = postMcp({
        auth: none(),
        instructions: (() => ({ trim: () => "spoofed" })) as never,
      });
      const nonStringResult = await readHandshake(nonStringPost, handshakeRequest(method));
      expect(nonStringResult).toMatch(/^Each invocation.*pollAfterMs/);
      expect(nonStringResult).not.toContain("spoofed");
      expect(invalidLogs.records).toContainEqual(
        expect.objectContaining({ level: "error", message: "MCP instructions resolver failed" }),
      );

      const asyncLogs = captureLogRecords();
      const rejectingPost = postMcp({
        auth: none(),
        instructions: async () => {
          throw new Error("async private error");
        },
      });
      const rejectedResult = await readHandshake(rejectingPost, handshakeRequest(method));
      expect(rejectedResult).toMatch(/^Each invocation.*pollAfterMs/);
      expect(rejectedResult).not.toContain("async private error");
      expect(asyncLogs.records).toContainEqual(
        expect.objectContaining({ level: "error", message: "MCP instructions resolver failed" }),
      );

      const abortLogs = captureLogRecords();
      const controller = new AbortController();
      const abortedPost = postMcp({
        auth: none(),
        instructions: async ({ signal }) => {
          controller.abort();
          throw signal.reason ?? new DOMException("Aborted", "AbortError");
        },
      });
      const base = handshakeRequest(method);
      const abortedRequest = new Request(base.url, {
        body: await base.text(),
        headers: base.headers,
        method: base.method,
        signal: controller.signal,
      });
      const abortedResponse = await abortedPost(abortedRequest);
      expect(abortedResponse.status).toBe(method === "server/discover" ? 499 : 200);
      expect(abortLogs.records).not.toContainEqual(
        expect.objectContaining({ level: "error", message: "MCP instructions resolver failed" }),
      );
    });

    it.each(["append", "replace"] as const)(
      "logs resolver failures and keeps the handshake working in %s mode",
      async (instructionsMode) => {
        const logs = captureLogRecords();
        const post = postMcp({
          auth: none(),
          instructions: () => {
            throw new Error("private resolver error");
          },
          instructionsMode,
        });
        const instructions = await readHandshake(post, handshakeRequest(method));
        if (instructionsMode === "append") {
          expect(instructions).toContain("pollAfterMs");
          expect(instructions).not.toContain("private resolver error");
        } else {
          expect(instructions).toBeUndefined();
        }
        expect(logs.records).toContainEqual(
          expect.objectContaining({ level: "error", message: "MCP instructions resolver failed" }),
        );
      },
    );
  });

  it("resolves instructions for legacy JSON-RPC batch initialize requests", async () => {
    const instructions = vi.fn(async () => "Batch guide.");
    const post = postMcp({ agent: false, auth: none(), instructions, tools: true });
    const response = await post(
      mcpRequest([
        {
          id: 1,
          jsonrpc: "2.0",
          method: "initialize",
          params: {
            capabilities: {},
            clientInfo: { name: "test-client", version: "0.0.0" },
            protocolVersion: MCP_LEGACY_PROTOCOL_VERSION,
          },
        },
      ]),
    );
    expect(response.status).toBe(200);
    await expect(jsonRpcResponse(response)).resolves.toMatchObject({
      result: { instructions: "Batch guide." },
    });
    expect(instructions).toHaveBeenCalledTimes(1);
  });

  it("rejects invalid instructions options at construction", () => {
    expect(() => mcpChannel({ auth: none(), instructions: 42 as never })).toThrow(
      new TypeError("mcpChannel instructions must be a string or a function."),
    );
    expect(() => mcpChannel({ auth: none(), instructionsMode: "invalid" as never })).toThrow(
      new TypeError('mcpChannel instructionsMode must be "append" or "replace".'),
    );
  });

  it("rejects cross-origin requests before running auth", async () => {
    const authenticate = vi.fn(() => principal);
    const channel = mcpChannel({ auth: authenticate });
    const route = channel.routes[1]!;
    if (route.transport === "websocket") throw new Error("expected HTTP route");

    const response = await route.handler(
      mcpRequest(
        {
          id: 1,
          jsonrpc: "2.0",
          method: "tools/list",
        },
        { origin: "https://attacker.example" },
      ),
      routeArgs(),
    );

    expect(response.status).toBe(403);
    expect(authenticate).not.toHaveBeenCalled();
  });

  it("refuses plain HTTP off loopback unless plainHttp accepts it", async () => {
    const authenticate = vi.fn(() => principal);
    const plain = (headers: Record<string, string> = {}) =>
      requestWithHost("http://agent.internal/mcp", {
        body: JSON.stringify({ id: 1, jsonrpc: "2.0", method: "tools/list" }),
        headers: {
          accept: "application/json, text/event-stream",
          "content-type": "application/json",
          ...headers,
        },
        method: "POST",
      });
    const handler = (plainHttp?: "loopback" | "forwarded-https" | "allow") => {
      const route = mcpChannel({ auth: authenticate, plainHttp }).routes[1]!;
      if (route.transport === "websocket") throw new Error("expected HTTP route");
      return route.handler;
    };

    expect((await handler()(plain(), routeArgs())).status).toBe(403);
    expect(authenticate).not.toHaveBeenCalled();
    expect((await handler("forwarded-https")(plain(), routeArgs())).status).toBe(403);
    const forwarded = plain({ "x-forwarded-proto": "https" });
    expect((await handler("forwarded-https")(forwarded, routeArgs())).status).toBe(200);
    expect((await handler("allow")(plain(), routeArgs())).status).toBe(200);
  });

  it("rejects oversized UTF-8 messages and input responses before starting work", async () => {
    const createSession = vi.fn();
    const channel = mcpChannel({ auth: none() });
    const route = channel.routes[1]!;
    if (route.transport === "websocket") throw new Error("expected HTTP route");

    const oversizedStart = await route.handler(
      mcpRequest({
        id: 1,
        jsonrpc: "2.0",
        method: "tools/call",
        params: {
          arguments: { message: "日".repeat(24 * 1_024) },
          name: "agent_start",
        },
      }),
      routeArgs(createSession),
    );
    await expect(jsonRpcResponse(oversizedStart)).resolves.toMatchObject({
      result: {
        content: [
          { text: expect.stringContaining("Invalid arguments for tool agent_start"), type: "text" },
        ],
        isError: true,
        structuredContent: { error: { code: "invalid_input", retryable: false } },
      },
    });

    const oversizedUpdate = await route.handler(
      mcpRequest({
        id: 2,
        jsonrpc: "2.0",
        method: "tools/call",
        params: {
          arguments: {
            invocationId: "inv",
            responses: [{ interactionId: "r", text: "日".repeat(6 * 1_024) }],
          },
          name: "agent_update",
        },
      }),
      routeArgs(createSession),
    );
    await expect(jsonRpcResponse(oversizedUpdate)).resolves.toMatchObject({
      result: { isError: true, structuredContent: { error: { code: "invalid_input" } } },
    });
    expect(createSession).not.toHaveBeenCalled();
  });

  it("mounts OAuth resource metadata and augments auth failures", async () => {
    const channel = mcpChannel({
      auth: oauthResource(
        withAuthChallenges(
          () => null,
          [{ parameters: { realm: "eve" }, scheme: "Basic" }, { scheme: "Bearer" }],
        ),
        {
          issuer: "https://issuer.example",
          resource: "https://agent.example/delegate",
          scopes: ["agent:invoke"],
        },
      ),
      route: "/delegate",
    });
    expect(channel.routes.map((route) => `${route.method} ${route.path}`)).toEqual([
      "GET /.well-known/oauth-protected-resource/delegate",
      "HEAD /.well-known/oauth-protected-resource/delegate",
      "OPTIONS /.well-known/oauth-protected-resource/delegate",
      "GET /delegate",
      "POST /delegate",
      "DELETE /delegate",
    ]);

    const metadataRoute = channel.routes[0]!;
    if (metadataRoute.transport === "websocket") throw new Error("expected HTTP route");
    const metadata = await metadataRoute.handler(
      requestWithHost("https://private.example/.well-known/oauth-protected-resource/delegate"),
      {} as never,
    );
    await expect(metadata.json()).resolves.toEqual({
      authorization_servers: ["https://issuer.example"],
      resource: "https://agent.example/delegate",
      scopes_supported: ["agent:invoke"],
    });
    expect(metadata.headers.get("access-control-allow-origin")).toBe("*");

    const route = channel.routes[4]!;
    if (route.transport === "websocket") throw new Error("expected HTTP route");
    const response = await route.handler(
      requestWithHost("https://private.example/delegate", { method: "POST" }),
      {} as never,
    );
    expect(response.status).toBe(401);
    const challenge = response.headers.get("www-authenticate");
    expect(challenge).toContain(
      'resource_metadata="https://agent.example/.well-known/oauth-protected-resource/delegate"',
    );
    expect(challenge).toContain('Basic realm="eve"');
    expect(challenge).toContain('scope="agent:invoke"');
    expect(challenge?.match(/\bBearer\b/g)).toHaveLength(1);
  });

  it("adds resource metadata only to explicit insufficient-scope responses", async () => {
    const genericChannel = mcpChannel({
      auth: oauthResource(
        () => {
          throw new ForbiddenError();
        },
        { issuer: "https://issuer.example", scopes: ["agent:invoke"] },
      ),
    });
    const genericRoute = genericChannel.routes[4]!;
    if (genericRoute.transport === "websocket") throw new Error("expected HTTP route");
    const generic = await genericRoute.handler(
      requestWithHost("https://agent.example/eve/v1/mcp", { method: "POST" }),
      {} as never,
    );
    expect(generic.status).toBe(403);
    expect(generic.headers.get("www-authenticate")).toBeNull();

    const scopedChannel = mcpChannel({
      auth: oauthResource(
        () => {
          throw new ForbiddenError({
            challenges: [
              {
                parameters: { error: "insufficient_scope", scope: "agent:admin" },
                scheme: "Bearer",
              },
            ],
          });
        },
        { issuer: "https://issuer.example", scopes: ["agent:invoke"] },
      ),
    });
    const scopedRoute = scopedChannel.routes[4]!;
    if (scopedRoute.transport === "websocket") throw new Error("expected HTTP route");
    const scoped = await scopedRoute.handler(
      requestWithHost("https://agent.example/eve/v1/mcp", { method: "POST" }),
      {} as never,
    );
    const scopedChallenge = scoped.headers.get("www-authenticate");
    expect(scoped.status).toBe(403);
    expect(scopedChallenge).toContain('error="insufficient_scope"');
    expect(scopedChallenge).toContain('scope="agent:admin"');
    expect(scopedChallenge).not.toContain('scope="agent:invoke"');
    expect(scopedChallenge).toContain(
      'resource_metadata="https://agent.example/.well-known/oauth-protected-resource/eve/v1/mcp"',
    );
    expect(scopedChallenge?.match(/\bBearer\b/g)).toHaveLength(1);
  });

  it("preserves invalid_token in the OAuth resource challenge", async () => {
    const channel = mcpChannel({
      auth: oauthResource(
        withAuthChallenges(() => null, [{ scheme: "Bearer" }]),
        {
          issuer: "https://issuer.example",
          scopes: ["agent:invoke"],
        },
      ),
    });
    const route = channel.routes[4]!;
    if (route.transport === "websocket") throw new Error("expected HTTP route");
    const response = await route.handler(
      requestWithHost("https://agent.example/eve/v1/mcp", {
        headers: { authorization: "Bearer expired-token" },
        method: "POST",
      }),
      {} as never,
    );

    expect(response.status).toBe(401);
    const challenge = response.headers.get("www-authenticate");
    expect(challenge).toContain('error="invalid_token"');
    expect(challenge).toContain('scope="agent:invoke"');
    expect(challenge).toContain(
      'resource_metadata="https://agent.example/.well-known/oauth-protected-resource/eve/v1/mcp"',
    );
    expect(challenge?.match(/\bBearer\b/g)).toHaveLength(1);
  });

  it("derives the protected resource from the public request origin", async () => {
    const channel = mcpChannel({
      auth: oauthResource(() => null, { issuer: "https://issuer.example" }),
      route: "/delegate",
    });
    const route = channel.routes[0]!;
    if (route.transport === "websocket") throw new Error("expected HTTP route");
    const response = await route.handler(
      requestWithHost("https://agent.example/.well-known/oauth-protected-resource/delegate"),
      {} as never,
    );
    await expect(response.json()).resolves.toEqual({
      authorization_servers: ["https://issuer.example"],
      resource: "https://agent.example/delegate",
    });
  });

  it("allows overriding the protected-resource metadata path", () => {
    const channel = mcpChannel({
      auth: oauthResource(() => null, {
        issuer: "https://issuer.example",
        metadataPath: "/.well-known/custom-resource",
      }),
    });
    expect(channel.routes.slice(0, 3).map((route) => `${route.method} ${route.path}`)).toEqual([
      "GET /.well-known/custom-resource",
      "HEAD /.well-known/custom-resource",
      "OPTIONS /.well-known/custom-resource",
    ]);
  });

  it("serves protected-resource metadata to cross-origin browser clients", async () => {
    const channel = mcpChannel({
      auth: oauthResource(() => null, { issuer: "https://issuer.example" }),
    });
    const [getRoute, headRoute, optionsRoute] = channel.routes;
    if (
      getRoute?.transport === "websocket" ||
      headRoute?.transport === "websocket" ||
      optionsRoute?.transport === "websocket" ||
      getRoute === undefined ||
      headRoute === undefined ||
      optionsRoute === undefined
    ) {
      throw new Error("expected HTTP metadata routes");
    }

    const origin = "https://client.example";
    const get = await getRoute.handler(
      requestWithHost("https://agent.example/.well-known/oauth-protected-resource/eve/v1/mcp", {
        headers: { origin },
      }),
      {} as never,
    );
    expect(get.status).toBe(200);
    expect(get.headers.get("access-control-allow-origin")).toBe("*");

    const head = await headRoute.handler(
      requestWithHost("https://agent.example/.well-known/oauth-protected-resource/eve/v1/mcp", {
        headers: { origin },
        method: "HEAD",
      }),
      {} as never,
    );
    expect(head.status).toBe(200);
    expect(head.headers.get("access-control-allow-origin")).toBe("*");
    expect(head.headers.get("content-type")).toContain("application/json");
    expect(await head.text()).toBe("");

    const options = await optionsRoute.handler(
      requestWithHost("https://agent.example/.well-known/oauth-protected-resource/eve/v1/mcp", {
        headers: {
          "access-control-request-headers": "authorization, mcp-protocol-version",
          "access-control-request-method": "GET",
          origin,
        },
        method: "OPTIONS",
      }),
      {} as never,
    );
    expect(options.status).toBe(204);
    expect(options.headers.get("access-control-allow-origin")).toBe("*");
    expect(options.headers.get("access-control-allow-methods")).toBe("GET, HEAD, OPTIONS");
    expect(options.headers.get("access-control-allow-headers")).toBe(
      "authorization, mcp-protocol-version",
    );
    expect(options.headers.get("vary")).toBe("Access-Control-Request-Headers");
  });
});

describe("mcpChannel tools", () => {
  const lookup: AgentToolDescription = {
    approval: false,
    description: "Looks up one order.",
    inputSchema: {
      properties: { id: { type: "string" } },
      required: ["id"],
      type: "object",
    },
    name: "lookup",
    outputSchema: { properties: { status: { type: "string" } }, type: "object" },
  };
  const shadow: AgentToolDescription = {
    approval: false,
    description: "An authored tool named like the channel's.",
    inputSchema: { type: "object" },
    name: "agent_start",
  };
  const note: AgentToolDescription = {
    approval: false,
    description: "Writes a note.",
    inputSchema: { type: "object" },
    name: "note",
  };

  function serve(
    options: Partial<McpChannelConfig>,
    invokeTool: InvokeToolFn = vi.fn(),
    tools: readonly AgentToolDescription[] = [shadow, lookup, note],
  ) {
    const channel = mcpChannel({ auth: () => principal, ...options });
    const post = channel.routes[1]!;
    if (post.transport === "websocket") throw new Error("expected HTTP route");
    const args = routeArgs(vi.fn(), {
      describe: async () => ({ name: "compiled-agent", skills: [], tools }),
      invokeTool,
    });
    return async (method: string, params?: unknown, headers?: Record<string, string>) =>
      (await jsonRpcResponse(
        await post.handler(mcpRequest({ id: 1, jsonrpc: "2.0", method, params }, headers), args),
      )) as { result?: Record<string, any>; error?: { code: number; message: string } };
  }

  it("lists the agent's tools after agent_*, and only them with agent: false", async () => {
    const names = async (rpc: ReturnType<typeof serve>) => {
      const response = await rpc("tools/list");
      expect(response.error).toBeUndefined();
      return response.result!.tools.map((tool: { name: string }) => tool.name);
    };
    const both = serve({ tools: true });
    expect(await names(both)).toEqual([
      "agent_start",
      "agent_get",
      "agent_update",
      "agent_cancel",
      "lookup",
      "note",
    ]);
    const listed = (await both("tools/list")).result!.tools;
    expect(listed[0].description).toContain("Investigates tasks.");
    expect(listed[4]).toMatchObject({
      inputSchema: lookup.inputSchema,
      outputSchema: lookup.outputSchema,
    });

    const toolsOnly = serve({ agent: false, tools: true });
    expect(await names(toolsOnly)).toEqual(["agent_start", "lookup", "note"]);
    const initialize = await toolsOnly("initialize", {
      capabilities: {},
      clientInfo: { name: "test-client", version: "0.0.0" },
      protocolVersion: MCP_LEGACY_PROTOCOL_VERSION,
    });
    expect(initialize.result!.instructions).toBeUndefined();

    expect(await names(serve({}))).toHaveLength(4);
    expect(() => mcpChannel({ agent: false, auth: none() })).toThrow(
      "mcpChannel publishes nothing with agent, tools, and skills all false. Enable one.",
    );
  });

  it.each([null, "lookup", [""], ["lookup", 1], Array(1)].map((include) => ({ include })))(
    "rejects invalid tools.include at channel construction ($include)",
    ({ include }) => {
      expect(() => mcpChannel({ auth: none(), tools: { include: include as never } })).toThrow(
        "mcpChannel tools.include must be an array of non-empty tool names.",
      );
    },
  );

  it("rejects non-function tools.filter at channel construction", () => {
    expect(() => mcpChannel({ auth: none(), tools: { filter: "lookup" as never } })).toThrow(
      new TypeError("mcpChannel tools.filter must be a function."),
    );
  });

  it("publishes and invokes only tools in the static allowlist", async () => {
    const invokeTool = vi.fn<InvokeToolFn>(async () => ({
      modelOutput: { type: "text", value: "Shipped." },
      output: { status: "shipped" },
      outcome: "completed",
    }));
    const rpc = serve({ agent: false, tools: { include: ["lookup"] } }, invokeTool);
    expect(
      (await rpc("tools/list")).result?.tools.map((tool: { name: string }) => tool.name),
    ).toEqual(["lookup"]);
    const blocked = await rpc("tools/call", { arguments: {}, name: "note" });
    const unknown = await serve({ agent: false, tools: true }, invokeTool, [lookup])("tools/call", {
      arguments: {},
      name: "note",
    });
    expect(blocked).toEqual(unknown);
    expect(blocked.error).toEqual({ code: -32602, message: "Tool note not found" });
    expect(invokeTool).not.toHaveBeenCalled();

    const called = await rpc("tools/call", { arguments: { id: "7" }, name: "lookup" });
    expect(called.result).toMatchObject({ structuredContent: { status: "shipped" } });
    expect(invokeTool).toHaveBeenCalledExactlyOnceWith("lookup", { id: "7" }, expect.any(Object));
  });

  it("returns an empty tools list with an empty allowlist, empty filter result, and still invokes filter on empty candidates", async () => {
    const rpc = serve({ agent: false, tools: { include: [] } });
    expect((await rpc("tools/list")).result?.tools).toEqual([]);

    const emptyFilter = vi.fn<McpToolsFilter>(() => []);
    const withEmptyInclude = serve({ agent: false, tools: { filter: emptyFilter, include: [] } });
    expect((await withEmptyInclude("tools/list")).result?.tools).toEqual([]);
    expect(emptyFilter).toHaveBeenCalledExactlyOnceWith({
      principal,
      signal: expect.any(AbortSignal),
      tools: [],
    });

    for (const returned of [[], new Set<string>()] as const) {
      const hidden = serve({ agent: false, tools: { filter: () => returned } });
      expect((await hidden("tools/list")).result?.tools).toEqual([]);
    }
  });

  it("does not warn about a reserved tool name when include excludes it, and freezes descriptors passed to filter", async () => {
    const logs = captureLogRecords();
    const cancelShadow: AgentToolDescription = {
      approval: false,
      description: "Shadows agent_cancel.",
      inputSchema: { type: "object" },
      name: "agent_cancel",
    };
    const annotatedLookup: AgentToolDescription = {
      ...lookup,
      annotations: { readOnlyHint: true },
    };
    const filter = vi.fn<McpToolsFilter>(({ tools }) => {
      expect(Object.isFrozen(tools)).toBe(true);
      expect(Object.isFrozen(tools[0])).toBe(true);
      expect(Object.isFrozen(tools[0]!.annotations)).toBe(true);
      return tools.map((tool) => tool.name);
    });
    const rpc = serve({ tools: { filter, include: ["lookup"] } }, vi.fn(), [
      cancelShadow,
      annotatedLookup,
      note,
    ]);
    expect(
      (await rpc("tools/list")).result?.tools.map((tool: { name: string }) => tool.name),
    ).toEqual(["agent_start", "agent_get", "agent_update", "agent_cancel", "lookup"]);
    expect(logs.records).not.toContainEqual(
      expect.objectContaining({
        level: "warn",
        message: expect.stringContaining('"agent_cancel"'),
      }),
    );
  });

  it("rechecks each caller's filter on list and call and keeps list cache hints private", async () => {
    const invokeTool = vi.fn<InvokeToolFn>(async () => ({
      modelOutput: { type: "text", value: "ok" },
      output: "ok",
      outcome: "completed",
    }));
    const rpc = serve(
      {
        agent: false,
        auth: (request) => ({ ...principal, principalId: request.headers.get("x-caller")! }),
        tools: {
          filter: async ({ principal }) =>
            principal.principalId === "alice" ? new Set(["note"]) : ["lookup"],
        },
      },
      invokeTool,
    );
    const list = (caller: string) =>
      rpc(
        "tools/list",
        {
          _meta: {
            "io.modelcontextprotocol/clientCapabilities": {},
            "io.modelcontextprotocol/clientInfo": { name: "test-client", version: "0.0.0" },
            "io.modelcontextprotocol/protocolVersion": MCP_PROTOCOL_VERSION,
          },
        },
        {
          "mcp-method": "tools/list",
          "mcp-protocol-version": MCP_PROTOCOL_VERSION,
          "x-caller": caller,
        },
      );
    for (const [caller, name] of [
      ["alice", "note"],
      ["bob", "lookup"],
    ] as const) {
      expect((await list(caller)).result).toMatchObject({
        cacheScope: "private",
        tools: [{ name }],
        ttlMs: 5 * 60 * 1000,
      });
    }
    const call = (caller: string) =>
      rpc("tools/call", { arguments: {}, name: "note" }, { "x-caller": caller });
    expect((await call("bob")).error).toEqual({ code: -32602, message: "Tool note not found" });
    expect(invokeTool).not.toHaveBeenCalled();
    expect((await call("alice")).result).toMatchObject({ content: [{ type: "text", text: "ok" }] });
    expect(invokeTool).toHaveBeenCalledExactlyOnceWith(
      "note",
      {},
      expect.objectContaining({
        auth: expect.objectContaining({ principalId: "alice" }),
      }),
    );
  });

  it("passes only eligible allowlisted tools to the filter and keeps built-in tools unchanged", async () => {
    const filter = vi.fn<McpToolsFilter>(() => ["note", "agent_start", "not-a-tool"]);
    const rpc = serve({ tools: { include: ["agent_start", "lookup"], filter } });
    expect(
      (await rpc("tools/list")).result?.tools.map((tool: { name: string }) => tool.name),
    ).toEqual(["agent_start", "agent_get", "agent_update", "agent_cancel"]);
    expect(filter).toHaveBeenCalledExactlyOnceWith({
      principal,
      signal: expect.any(AbortSignal),
      tools: [lookup],
    });
  });

  it.each<[string, McpToolsFilter]>([
    [
      "throws synchronously",
      () => {
        throw new Error("sync private filter failure");
      },
    ],
    [
      "rejects",
      async () => {
        throw new Error("private filter failure");
      },
    ],
    ["returns a non-collection", () => "private filter failure" as never],
    ["returns a non-string array entry", () => ["lookup", 1] as never],
    ["returns a non-string set entry", () => new Set(["lookup", 1]) as never],
  ])("fails closed with the request id and logs when a filter %s", async (_label, filter) => {
    const logs = captureLogRecords();
    const invokeTool = vi.fn<InvokeToolFn>();
    const rpc = serve({ agent: false, tools: { filter } }, invokeTool);
    for (const response of [
      await rpc("tools/list"),
      await rpc("tools/call", { arguments: { id: "7" }, name: "lookup" }),
    ]) {
      expect(response).toEqual({
        error: {
          code: -32603,
          message: expect.stringMatching(
            /^The server could not select tools\. \(errorId: [\w-]+\)$/,
          ),
        },
        id: 1,
        jsonrpc: "2.0",
      });
    }
    expect(logs.records).toContainEqual(
      expect.objectContaining({ level: "error", message: "MCP tool filter failed" }),
    );
    expect(invokeTool).not.toHaveBeenCalled();
  });

  it("evaluates tools.filter lazily only on tools/list and non-built-in tools/call, within request trace context", async () => {
    const filter = vi.fn<McpToolsFilter>(async () => {
      throw new Error("filter unavailable");
    });
    const channel = mcpChannel({
      auth: () => principal,
      resources: [
        {
          name: "Card",
          read: () => "hello",
          uri: "ui://app/card",
        },
      ],
      skills: true,
      tools: { filter },
    });
    const [getRoute, postRoute, deleteRoute] = channel.routes;
    if (
      !getRoute ||
      !postRoute ||
      !deleteRoute ||
      getRoute.transport === "websocket" ||
      postRoute.transport === "websocket" ||
      deleteRoute.transport === "websocket"
    ) {
      throw new Error("expected HTTP routes");
    }
    const files: SkillFileSource = {
      listDirectories: async () => [],
      listFiles: async () => [{ path: "SKILL.md", size: 5 }],
      readFile: async () => new TextEncoder().encode("Body\n"),
    };
    const args = attachSkillFileSource(
      routeArgs(vi.fn(), {
        describe: async () => ({
          name: "compiled-agent",
          skills: [{ description: "Runs the kennel.", name: "handbook" }],
          tools: [lookup, note],
        }),
        invokeTool: vi.fn(),
      }),
      files,
    );

    expect(
      (
        await getRoute.handler(
          requestWithHost("https://agent.example/mcp", { method: "GET" }),
          args,
        )
      ).status,
    ).toBe(405);
    expect(
      (
        await deleteRoute.handler(
          requestWithHost("https://agent.example/mcp", { method: "DELETE" }),
          args,
        )
      ).status,
    ).toBe(405);
    expect(
      (
        await postRoute.handler(
          mcpRequest(
            { id: "bad-accept", jsonrpc: "2.0", method: "tools/list" },
            { accept: "text/plain" },
          ),
          args,
        )
      ).status,
    ).toBe(406);

    for (const request of [
      handshakeRequest("initialize"),
      handshakeRequest("server/discover"),
      mcpRequest({ id: "ping-1", jsonrpc: "2.0", method: "ping" }),
      mcpRequest({ id: "res-1", jsonrpc: "2.0", method: "resources/list" }),
      mcpRequest({ id: "skill-1", jsonrpc: "2.0", method: "skills/list" }),
      mcpRequest({
        id: "builtin-1",
        jsonrpc: "2.0",
        method: "tools/call",
        params: { arguments: { invocationId: "" }, name: "agent_get" },
      }),
    ]) {
      const response = await postRoute.handler(request, args);
      expect(response.status).toBe(200);
      const body = (await jsonRpcResponse(response)) as { error?: unknown; result?: unknown };
      expect(body.error).toBeUndefined();
      expect(body.result).toBeDefined();
    }
    expect(filter).not.toHaveBeenCalled();

    const modernError = await postRoute.handler(
      mcpRequest(
        {
          id: "list-req-9",
          jsonrpc: "2.0",
          method: "tools/list",
          params: {
            _meta: {
              "io.modelcontextprotocol/clientCapabilities": {},
              "io.modelcontextprotocol/clientInfo": { name: "test-client", version: "0.0.0" },
              "io.modelcontextprotocol/protocolVersion": MCP_PROTOCOL_VERSION,
            },
          },
        },
        { "mcp-method": "tools/list", "mcp-protocol-version": MCP_PROTOCOL_VERSION },
      ),
      args,
    );
    await expect(jsonRpcResponse(modernError)).resolves.toEqual({
      error: {
        code: -32603,
        message: expect.stringMatching(/^The server could not select tools\. \(errorId: [\w-]+\)$/),
      },
      id: "list-req-9",
      jsonrpc: "2.0",
    });
    expect(filter).toHaveBeenCalledTimes(1);

    const mixedBatch = await postRoute.handler(
      mcpRequest([
        {
          id: "batch-builtin",
          jsonrpc: "2.0",
          method: "tools/call",
          params: { arguments: { invocationId: "" }, name: "agent_get" },
        },
        { id: "batch-list", jsonrpc: "2.0", method: "tools/list" },
      ]),
      args,
    );
    expect(mixedBatch.status).toBe(200);
    const batchEvents = (await mixedBatch.text())
      .split("\n")
      .filter((line) => line.startsWith("data: "))
      .map((line) => JSON.parse(line.slice("data: ".length)) as Record<string, unknown>);
    expect(batchEvents).toContainEqual(
      expect.objectContaining({ id: "batch-builtin", result: expect.any(Object) }),
    );
    expect(batchEvents).toContainEqual(
      expect.objectContaining({
        error: expect.objectContaining({ code: -32603 }),
        id: "batch-list",
      }),
    );

    const contextManager = new AsyncLocalStorageContextManager().enable();
    otelContext.setGlobalContextManager(contextManager);
    try {
      let seenTraceId: string | undefined;
      const tracedRpc = serve({
        agent: false,
        tools: {
          filter: ({ tools }) => {
            seenTraceId = otelTrace.getSpan(otelContext.active())?.spanContext().traceId;
            return tools.map((tool) => tool.name);
          },
        },
      });
      const traceId = "4bf92f3577b34da6a3ce929d0e0e4736";
      const listed = await tracedRpc("tools/list", {
        _meta: { traceparent: `00-${traceId}-00f067aa0ba902b7-01` },
      });
      expect(listed.error).toBeUndefined();
      expect(seenTraceId).toBe(traceId);
    } finally {
      contextManager.disable();
      otelContext.disable();
    }
  });

  it("filters as the forwarded user, not the route caller or named initiator", async () => {
    const alice = { ...principal, principalId: "alice" };
    const bob = { ...principal, principalId: "bob" };
    const forwarded = { ...alice, attributes: { "eve:forwarded-by": principal.principalId } };
    const headers = {
      "eve-forwarded-principal": Buffer.from(
        JSON.stringify({ current: alice, initiator: bob }),
      ).toString("base64url"),
    };
    const invokeTool = vi.fn<InvokeToolFn>(async () => ({
      modelOutput: { type: "text", value: "ok" },
      output: "ok",
      outcome: "completed",
    }));
    const filter = vi.fn<McpToolsFilter>(({ principal }) =>
      principal.principalId === "alice" ? ["note"] : [],
    );
    const rpc = serve(
      {
        agent: false,
        tools: { filter },
        trustedForwarders: (caller) => caller.principalId === principal.principalId,
      },
      invokeTool,
    );
    expect((await rpc("tools/list", undefined, headers)).result?.tools).toMatchObject([
      { name: "note" },
    ]);
    expect(
      (await rpc("tools/call", { arguments: { id: "7" }, name: "lookup" }, headers)).error,
    ).toEqual({ code: -32602, message: "Tool lookup not found" });
    expect(invokeTool).not.toHaveBeenCalled();
    expect(
      (await rpc("tools/call", { arguments: {}, name: "note" }, headers)).result,
    ).toMatchObject({
      content: [{ type: "text", text: "ok" }],
    });
    expect(filter.mock.calls.map(([context]) => context.principal)).toEqual([
      forwarded,
      forwarded,
      forwarded,
    ]);
    expect(invokeTool).toHaveBeenCalledExactlyOnceWith(
      "note",
      {},
      expect.objectContaining({ auth: forwarded }),
    );
  });

  it("publishes MCP metadata when authored and omits it when unset", async () => {
    const annotations = {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    };
    const tools: readonly AgentToolDescription[] = [
      { ...lookup, title: "Look up an order", annotations },
      { ...note, annotations: { readOnlyHint: true } },
      { ...note, name: "titled", title: "Only a title" },
      { ...note, name: "plain" },
    ];
    const rpc = serve({ agent: false, tools: true }, vi.fn(), tools);

    const { result } = await rpc("tools/list");
    expect(result!.tools).toEqual([
      expect.objectContaining({ name: "lookup", title: "Look up an order", annotations }),
      expect.objectContaining({ name: "note", annotations: { readOnlyHint: true } }),
      expect.objectContaining({ name: "titled", title: "Only a title" }),
      expect.objectContaining({ name: "plain" }),
    ]);
    expect(result!.tools[1]).not.toHaveProperty("title");
    expect(result!.tools[1].annotations).toEqual({ readOnlyHint: true });
    expect(result!.tools[2]).not.toHaveProperty("annotations");
    expect(result!.tools[3]).not.toHaveProperty("title");
    expect(result!.tools[3]).not.toHaveProperty("annotations");

    const channel = mcpChannel({ agent: false, auth: () => principal, tools: true });
    const post = channel.routes[1]!;
    if (post.transport === "websocket") throw new Error("expected HTTP route");
    const modern = (await jsonRpcResponse(
      await post.handler(
        mcpRequest(
          {
            id: 2,
            jsonrpc: "2.0",
            method: "tools/list",
            params: {
              _meta: {
                "io.modelcontextprotocol/clientCapabilities": {},
                "io.modelcontextprotocol/clientInfo": { name: "test-client", version: "0.0.0" },
                "io.modelcontextprotocol/protocolVersion": MCP_PROTOCOL_VERSION,
              },
            },
          },
          { "mcp-method": "tools/list", "mcp-protocol-version": MCP_PROTOCOL_VERSION },
        ),
        routeArgs(vi.fn(), {
          describe: async () => ({ name: "compiled-agent", skills: [], tools }),
          invokeTool: vi.fn(),
        }),
      ),
    )) as { result?: { tools: Record<string, unknown>[] } };
    expect(modern.result!.tools[0]).toMatchObject({
      annotations,
      name: "lookup",
      title: "Look up an order",
    });
    expect(modern.result!.tools[1]!.annotations).toEqual({ readOnlyHint: true });
  });

  it("describes once per request, and serves skills only from the route's skill files", async () => {
    const describe = vi.fn<() => Promise<AgentDescription>>(async () => ({
      name: "compiled-agent",
      skills: [{ description: "Runs the kennel.", name: "handbook" }],
      tools: [lookup],
    }));
    const files: SkillFileSource = {
      listFiles: async () => [{ path: "SKILL.md", size: 5 }],
      listDirectories: async () => [],
      readFile: async () => new TextEncoder().encode("Body\n"),
    };
    const channel = mcpChannel({ agent: false, auth: () => principal, skills: true, tools: true });
    const post = channel.routes[1]!;
    if (post.transport === "websocket") throw new Error("expected HTTP route");
    const rpc = async (method: string, args: RouteHandlerArgs) =>
      (await jsonRpcResponse(
        await post.handler(mcpRequest({ id: 1, jsonrpc: "2.0", method }), args),
      )) as { result?: Record<string, any>; error?: object };

    const args = attachSkillFileSource(routeArgs(vi.fn(), { describe }), files);
    expect(
      (await rpc("tools/list", args)).result!.tools.map((t: { name: string }) => t.name),
    ).toEqual(["lookup"]);
    expect(describe).toHaveBeenCalledTimes(1);
    expect((await rpc("skills/list", args)).result!.skills).toEqual([
      expect.objectContaining({ uri: "skill://handbook/SKILL.md" }),
    ]);
    expect(describe).toHaveBeenCalledTimes(2);

    const bare = routeArgs(vi.fn(), { describe });
    const response = await post.handler(
      mcpRequest({ id: 1, jsonrpc: "2.0", method: "tools/list" }),
      bare,
    );
    expect(response.status).toBe(500);
    const toolsOnly = serve({ agent: false, tools: true });
    expect((await toolsOnly("tools/list")).result!.tools).toHaveLength(3);
  });

  it("returns non-object output as structured content when the tool declares a schema", async () => {
    const count: AgentToolDescription = {
      approval: false,
      description: "Counts orders.",
      inputSchema: { type: "object" },
      name: "count",
      outputSchema: { type: "number" },
    };
    const invokeTool = vi.fn<InvokeToolFn>(async () => ({
      modelOutput: { type: "json", value: 42 },
      output: 42,
      outcome: "completed",
    }));
    const rpc = serve({ agent: false, tools: true }, invokeTool, [count]);
    const called = (await rpc("tools/call", { arguments: {}, name: "count" })).result!;
    expect(called.isError).toBeUndefined();
    expect(called.structuredContent).toEqual({ result: 42 });
  });

  it("returns the model projection, not the raw output, as the text of a published tool result", async () => {
    const records: AgentToolDescription = {
      approval: false,
      description: "Lists records.",
      inputSchema: { type: "object" },
      name: "records",
    };
    const raw = [{ id: 1, secret: "hunter2" }];
    const call = async (modelOutput: ToolModelOutput) => {
      const invokeTool = vi.fn<InvokeToolFn>(async () => ({
        modelOutput,
        output: raw,
        outcome: "completed",
      }));
      const rpc = serve({ agent: false, tools: true }, invokeTool, [records]);
      return (await rpc("tools/call", { arguments: {}, name: "records" })).result!;
    };

    const redacted = await call({ type: "json", value: [{ id: 1 }] });
    expect(redacted).toEqual({ content: [{ text: '[{"id":1}]', type: "text" }] });

    const offloaded = await call({ type: "text", value: "Saved to /tmp/.eve/tool-results/x.json" });
    expect(offloaded).toEqual({
      content: [{ text: "Saved to /tmp/.eve/tool-results/x.json", type: "text" }],
    });

    const parts = await call({
      type: "content",
      value: [
        { type: "text", text: "id 1" },
        { type: "file", data: { type: "data", data: "AAAA" }, mediaType: "image/png" },
        { type: "text", text: "done" },
      ],
    });
    expect(parts).toEqual({
      content: [
        { text: "id 1", type: "text" },
        { data: "AAAA", mimeType: "image/png", type: "image" },
        { text: "done", type: "text" },
      ],
    });

    const files = await call({
      type: "content",
      value: [
        {
          type: "file",
          data: { type: "data", data: "JVBERi0=" },
          mediaType: "application/pdf",
          filename: "a b.pdf",
        },
        {
          type: "file",
          data: { type: "url", url: "https://example.com/x.png" },
          mediaType: "image/png",
        },
      ],
    });
    expect(files).toEqual({
      content: [
        {
          resource: { blob: "JVBERi0=", mimeType: "application/pdf", uri: "file:///a%20b.pdf" },
          type: "resource",
        },
        {
          mimeType: "image/png",
          name: "https://example.com/x.png",
          type: "resource_link",
          uri: "https://example.com/x.png",
        },
      ],
    });
    expect(JSON.stringify([redacted, offloaded, parts, files])).not.toContain("hunter2");
  });

  it("runs each call through invokeTool as the caller and maps its outcome", async () => {
    const completed = (output: unknown, text?: string): InvokeToolResult => ({
      modelOutput:
        text === undefined ? { type: "json", value: output } : { type: "text", value: text },
      output,
      outcome: "completed",
    });
    const rows: Array<[string, InvokeToolResult, object]> = [
      [
        "lookup",
        completed({ status: "shipped" }),
        {
          content: [{ text: '{"status":"shipped"}', type: "text" }],
          structuredContent: { status: "shipped" },
        },
      ],
      ["note", completed("saved", "Saved."), { content: [{ text: "Saved.", type: "text" }] }],
      [
        "note",
        {
          modelOutput: { type: "error-text", value: "Not saved.\n\n[exit code: 1]" },
          output: { exitCode: 1 },
          outcome: "completed",
        },
        { content: [{ text: "Not saved.\n\n[exit code: 1]", type: "text" }], isError: true },
      ],
      [
        "note",
        { outcome: "failed", error: { code: "INVALID_INPUT", message: "Bad id." } },
        { code: "invalid_input" },
      ],
      [
        "note",
        { outcome: "rejected", reason: "Not today.", cause: { policy: "approval" } },
        { code: "denied", message: "Not today." },
      ],
      [
        "note",
        {
          outcome: "rejected",
          reason: 'The tool "note" was denied by its approval policy.',
          cause: { policy: "approval" },
        },
        { code: "denied", message: expect.stringContaining("approval") },
      ],
      ["note", { outcome: "rejected", reason: "approval-required" }, { code: "approval_required" }],
      [
        "note",
        { connections: ["linear"], outcome: "rejected", reason: "sign-in-required" },
        { code: "authorization_required", message: expect.stringContaining("linear") },
      ],
      [
        "note",
        { outcome: "failed", error: { code: "TOOL_FAILED", message: "Boom." } },
        { code: "internal", message: "Boom." },
      ],
    ];
    for (const [name, result, expected] of rows) {
      const invokeTool = vi.fn<InvokeToolFn>(async () => result);
      const rpc = serve({ tools: true }, invokeTool);
      const args = name === "lookup" ? { id: "7" } : {};
      const called = (await rpc("tools/call", { arguments: args, name })).result!;
      if ("code" in expected) {
        expect(called, result.outcome).toMatchObject({
          isError: true,
          structuredContent: { error: expected },
        });
      } else {
        expect(called, result.outcome).toMatchObject(expected);
      }
      expect(invokeTool).toHaveBeenCalledWith(name, args, {
        auth: principal,
        initiator: principal,
        signal: expect.any(AbortSignal),
      });
    }
  });

  it("runs published tools as the user a trusted forwarder names, and agent_* as the forwarder", async () => {
    const alice: SessionAuthContext = {
      attributes: { team: "équipe" },
      authenticator: "oidc",
      principalId: "alice",
      principalType: "user",
    };
    const encode = (text: string) => Buffer.from(text).toString("base64url");
    const bob: SessionAuthContext = { ...alice, attributes: {}, principalId: "bob" };
    const json = JSON.stringify({ current: alice });
    const valid = encode(json);
    const withInitiator = encode(JSON.stringify({ current: alice, initiator: bob }));
    const sized = (bytes: number) => encode(json + " ".repeat(bytes - Buffer.byteLength(json)));
    const trusted = {
      trustedForwarders: (forwarder: SessionAuthContext) =>
        forwarder.authenticator === principal.authenticator &&
        forwarder.principalId === principal.principalId,
    };
    const forwardedAlice = {
      ...alice,
      attributes: { ...alice.attributes, "eve:forwarded-by": "user-1" },
    };
    const forwardedBob = { ...bob, attributes: { "eve:forwarded-by": "user-1" } };
    function post(
      options: Partial<McpChannelConfig>,
      header: string | undefined,
      tool: string,
      overrides: { createSession?: () => Promise<never>; invokeTool?: InvokeToolFn },
    ) {
      const args = routeArgs(overrides.createSession, {
        describe: async () => ({ name: "compiled-agent", skills: [], tools: [note] }),
        invokeTool: overrides.invokeTool,
      });
      const route = mcpChannel({
        auth: () => ({ ...principal, allowToolStubs: true }),
        tools: true,
        ...options,
      }).routes[1]!;
      if (route.transport === "websocket") throw new Error("expected HTTP route");
      const params = { arguments: tool === "agent_start" ? { message: "hi" } : {}, name: tool };
      const body = { id: 1, jsonrpc: "2.0", method: "tools/call", params };
      return route.handler(
        mcpRequest(body, header ? { "eve-forwarded-principal": header } : {}),
        args,
      );
    }
    type Ran = readonly [object, object];
    const rows: Array<[string, string?, Partial<McpChannelConfig>?, (number | Ran)?, string?]> = [
      ["no header", undefined, trusted, [principal, principal]],
      ["a valid header", valid, trusted, [forwardedAlice, forwardedAlice]],
      ["a header naming an initiator", withInitiator, trusted, [forwardedAlice, forwardedBob]],
      ["a header at the 16 KiB cap", sized(12_288), trusted, [forwardedAlice, forwardedAlice]],
      ["a padded header", `${valid}=`, trusted, 400, "unpadded base64url"],
      ["not a principal", encode('{"current":{}}'), trusted, 400, "Invalid forwardedPrincipal"],
      ["a header over 16 KiB", sized(12_289), trusted, 400, "at most 16384 bytes"],
      ["an untrusted forwarder", valid, { trustedForwarders: () => false }, 403, "not authorized"],
      [
        "an anonymous forwarder",
        valid,
        { auth: none(), trustedForwarders: () => true },
        403,
        "anonymous",
      ],
      [
        "no trustedForwarders",
        valid,
        {},
        403,
        "This deployment does not accept a forwarded principal.",
      ],
    ];
    for (const [label, header, options, expected, error] of rows) {
      const invokeTool = vi.fn<InvokeToolFn>(async () => ({
        modelOutput: { type: "text", value: "ok" },
        output: "ok",
        outcome: "completed",
      }));
      const response = await post(options!, header, "note", { invokeTool });
      if (typeof expected === "number") {
        expect(response.status, label).toBe(expected);
        expect(((await response.json()) as { error: string }).error, label).toContain(error);
        expect(invokeTool, label).not.toHaveBeenCalled();
        continue;
      }
      expect(response.status, label).toBe(200);
      const [auth, initiator] = expected as Ran;
      expect(invokeTool.mock.calls[0]![2], label).toEqual({
        auth,
        initiator,
        signal: expect.any(AbortSignal),
        forwardedBy: auth === principal ? undefined : principal,
      });
    }

    const createSession = vi.fn(async (_input: unknown) => {
      throw new Error("stop after createSession");
    });
    await post(trusted, valid, "agent_start", { createSession: createSession as never });
    expect((createSession.mock.calls[0]![0] as { auth: unknown }).auth).toEqual(principal);
  });

  it("advertises tool sessions and honours a key only from clients that declare them", async () => {
    const channel = mcpChannel({ auth: () => principal, skills: true, tools: true });
    const post = channel.routes[1]!;
    if (post.transport === "websocket") throw new Error("expected HTTP route");
    const invokeTool = vi.fn<InvokeToolFn>(async () => ({
      modelOutput: { type: "text", value: "Saved." },
      output: "saved",
      outcome: "completed",
    }));
    const files: SkillFileSource = {
      listDirectories: async () => [],
      listFiles: async () => [],
      readFile: async () => new Uint8Array(),
    };
    const args = attachSkillFileSource(
      routeArgs(vi.fn(), {
        describe: async () => ({ name: "compiled-agent", skills: [], tools: [note] }),
        invokeTool,
      }),
      files,
    );
    const modern = (method: string, params: object, capabilities: object) => {
      const headers: Record<string, string> = {
        "mcp-method": method,
        "mcp-protocol-version": MCP_PROTOCOL_VERSION,
      };
      if (method === "tools/call") headers["mcp-name"] = "note";
      return mcpRequest(
        {
          id: 1,
          jsonrpc: "2.0",
          method,
          params: {
            ...params,
            _meta: {
              ...(params as { _meta?: object })._meta,
              "io.modelcontextprotocol/clientCapabilities": capabilities,
              "io.modelcontextprotocol/clientInfo": { name: "test-client", version: "0.0.0" },
              "io.modelcontextprotocol/protocolVersion": MCP_PROTOCOL_VERSION,
            },
          },
        },
        headers,
      );
    };

    const discovered = (await jsonRpcResponse(
      await post.handler(modern("server/discover", {}, {}), args),
    )) as { result: { capabilities: Record<string, unknown> } };
    expect(discovered.result.capabilities.extensions).toEqual({
      "dev.eve/tool-sessions": {},
      "io.modelcontextprotocol/skills": { directoryRead: true },
    });

    const declared = { extensions: { "dev.eve/tool-sessions": {} } };
    const call = { _meta: { "dev.eve/tool-session": "desk" }, arguments: {}, name: "note" };
    const rows: Array<[string, Request, string | undefined]> = [
      ["declaring client", modern("tools/call", call, declared), "desk"],
      ["undeclaring client", modern("tools/call", call, {}), undefined],
      [
        "2025-era client",
        mcpRequest({
          id: 1,
          jsonrpc: "2.0",
          method: "tools/call",
          params: {
            ...call,
            _meta: { ...call._meta, "io.modelcontextprotocol/clientCapabilities": declared },
          },
        }),
        undefined,
      ],
    ];
    for (const [client, request, key] of rows) {
      invokeTool.mockClear();
      await post.handler(request, args);
      expect(invokeTool, client).toHaveBeenCalledOnce();
      expect(invokeTool.mock.calls[0]![2].key, client).toBe(key);
    }
  });

  it("scopes a forwarded tool session to the verified router, whatever the header claims", async () => {
    const router = (principalId: string): SessionAuthContext => ({
      ...principal,
      principalId,
      principalType: "service",
    });
    const routers = { a: router("router-a"), b: router("router-b") };
    const channel = mcpChannel({
      auth: (request) => routers[request.headers.get("x-router") as "a" | "b"],
      tools: true,
      trustedForwarders: () => true,
    });
    const post = channel.routes[1]!;
    if (post.transport === "websocket") throw new Error("expected HTTP route");
    const invokeTool = vi.fn<InvokeToolFn>(async () => ({
      modelOutput: { type: "text", value: "ok" },
      output: "ok",
      outcome: "completed",
    }));
    const args = routeArgs(vi.fn(), {
      describe: async () => ({ name: "compiled-agent", skills: [], tools: [note] }),
      invokeTool,
    });
    const alice: SessionAuthContext = {
      attributes: { "eve:forwarded-by": "router-b" },
      authenticator: "oidc",
      principalId: "alice",
      principalType: "user",
    };
    const call = (via: "a" | "b") =>
      post.handler(
        mcpRequest(
          {
            id: 1,
            jsonrpc: "2.0",
            method: "tools/call",
            params: {
              _meta: {
                "dev.eve/tool-session": "desk",
                "io.modelcontextprotocol/clientCapabilities": {
                  extensions: { "dev.eve/tool-sessions": {} },
                },
                "io.modelcontextprotocol/clientInfo": { name: "router", version: "0.0.0" },
                "io.modelcontextprotocol/protocolVersion": MCP_PROTOCOL_VERSION,
              },
              arguments: {},
              name: "note",
            },
          },
          {
            "eve-forwarded-principal": Buffer.from(JSON.stringify({ current: alice })).toString(
              "base64url",
            ),
            "mcp-method": "tools/call",
            "mcp-name": "note",
            "mcp-protocol-version": MCP_PROTOCOL_VERSION,
            "x-router": via,
          },
        ),
        args,
      );

    await call("a");
    await call("b");
    const [viaA, viaB] = invokeTool.mock.calls.map((call) => call[2]);
    expect(viaA).toMatchObject({
      auth: { principalId: "alice" },
      forwardedBy: routers.a,
      key: "desk",
    });
    expect(viaB).toMatchObject({
      auth: { principalId: "alice" },
      forwardedBy: routers.b,
      key: "desk",
    });
    expect(deriveToolSessionId({ ...viaA!, current: viaA!.auth, key: "desk" })).not.toBe(
      deriveToolSessionId({ ...viaB!, current: viaB!.auth, key: "desk" }),
    );
  });

  it("checks arguments against the tool's JSON schema before invoking it", async () => {
    const invokeTool = vi.fn<InvokeToolFn>();
    const rpc = serve({ tools: true }, invokeTool);
    const called = await rpc("tools/call", { arguments: { id: 7 }, name: "lookup" });
    expect(called.error).toBeUndefined();
    expect(called.result).toMatchObject({
      isError: true,
      structuredContent: { error: { code: "invalid_input", retryable: false } },
    });
    expect(invokeTool).not.toHaveBeenCalled();
  });
});

function routeArgs(
  createSession: () => Promise<never> = vi.fn(),
  overrides: Partial<RouteHandlerArgs> = {},
): RouteHandlerArgs {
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
    attachAgentInfoRouteResponse(attachRouteSessionCreator(args, createSession), async () =>
      Response.json({
        agent: {
          description: "Investigates tasks.",
          name: "compiled-agent",
        },
      }),
    ),
    "mcp",
  );
}

function postMcp(config: McpChannelConfig) {
  const route = mcpChannel(config).routes[1]!;
  if (route.transport === "websocket") throw new Error("expected HTTP route");
  const args = routeArgs(vi.fn(), {
    describe: async () => ({ name: "compiled-agent", skills: [], tools: [] }),
  });
  return (request: Request) => route.handler(request, args);
}

function handshakeRequest(
  method: (typeof handshakes)[number],
  headers: Record<string, string> = {},
) {
  const clientInfo = { name: "test-client", version: "0.0.0" };
  if (method === "initialize") {
    return mcpRequest(
      {
        id: 1,
        jsonrpc: "2.0",
        method,
        params: {
          capabilities: {},
          clientInfo,
          protocolVersion: MCP_LEGACY_PROTOCOL_VERSION,
        },
      },
      headers,
    );
  }
  return mcpRequest(
    {
      id: 1,
      jsonrpc: "2.0",
      method,
      params: {
        _meta: {
          "io.modelcontextprotocol/clientCapabilities": {},
          "io.modelcontextprotocol/clientInfo": clientInfo,
          "io.modelcontextprotocol/protocolVersion": MCP_PROTOCOL_VERSION,
        },
      },
    },
    { "mcp-method": method, "mcp-protocol-version": MCP_PROTOCOL_VERSION, ...headers },
  );
}

async function readHandshake(post: ReturnType<typeof postMcp>, request: Request) {
  const response = await post(request);
  expect(response.status).toBe(200);
  const body = (await jsonRpcResponse(response)) as { result: { instructions?: string } };
  return body.result.instructions;
}

function mcpRequest(body: unknown, headers: Record<string, string> = {}): Request {
  return new Request("https://agent.example/mcp", {
    body: JSON.stringify(body),
    headers: {
      accept: "application/json, text/event-stream",
      "content-type": "application/json",
      host: "agent.example",
      ...headers,
    },
    method: "POST",
  });
}

function requestWithHost(url: string, init: RequestInit = {}): Request {
  const target = new URL(url);
  return new Request(url, {
    ...init,
    headers: { host: target.host, ...Object.fromEntries(new Headers(init.headers)) },
  });
}

async function jsonRpcResponse(response: Response): Promise<unknown> {
  if (!response.headers.get("content-type")?.includes("text/event-stream")) {
    return await response.json();
  }
  const data = (await response.text()).split("\n").find((line) => line.startsWith("data: "));
  if (data === undefined) throw new Error("MCP SSE response did not contain a data event.");
  return JSON.parse(data.slice("data: ".length));
}
