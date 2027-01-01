import { beforeEach, describe, expect, it, vi } from "vitest";

import { resolveInstalledPackageInfo } from "#internal/application/package.js";

import { contextStorage, ContextContainer } from "#context/container.js";
import { AuthKey, InitiatorAuthKey, SessionKey, type SessionAuthContext } from "#context/keys.js";
import {
  ConnectionAuthorizationRequiredError,
  isConnectionAuthorizationFailedError,
  isConnectionAuthorizationRequiredError,
} from "#connections/errors.js";
import type { SessionContext } from "#context/session-context.js";
import type { ResolvedConnectionDefinition } from "#compiler/types.js";
import type { ConnectionCallbackContext } from "#shared/connection-types.js";
import {
  createConnectionApproval,
  withConnectionApproval,
} from "#connections/runtime/approval-scope.js";
import { passesToolFilter } from "#connections/runtime/tool-filter.js";
import { ConnectionAuthorizationTokensKey } from "#connections/runtime/authorization-tokens.js";
import {
  isMcpAuthChallengeResult,
  isMcpAuthRequiredError,
  MCP_RESPONSE_PARSE_ERROR_MESSAGE,
  McpConnectionClient,
  resolveHeaders,
} from "#connections/runtime/mcp-client.js";

const { createMCPClient } = vi.hoisted(() => ({
  createMCPClient: vi.fn(),
}));

vi.mock("@ai-sdk/mcp", () => ({
  createMCPClient,
}));

function ctxWithAuth(current: SessionAuthContext | null): ContextContainer {
  const ctx = new ContextContainer();
  ctx.set(AuthKey, current);
  ctx.set(SessionKey, {
    auth: { current, initiator: current },
    sessionId: "session-1",
    turn: { id: "turn-1", sequence: 0 },
  });
  return ctx;
}

function userAuth(id: string, issuer = "idp"): SessionAuthContext {
  return {
    attributes: {},
    authenticator: "jwt-hmac",
    issuer,
    principalId: id,
    principalType: "user",
  };
}

function staticToken(token: string) {
  return {
    getToken: async () => ({ token }),
    principalType: "app" as const,
  };
}

function makeConnection(
  overrides: Partial<ResolvedConnectionDefinition> = {},
): ResolvedConnectionDefinition {
  return {
    authorization: staticToken("test-token"),
    connectionName: "test",
    description: "test connection",
    logicalPath: "connections/test.ts",
    protocol: "mcp",
    sourceId: "connections/test",
    sourceKind: "module",
    url: "https://mcp.example.com",
    ...overrides,
  };
}

describe("McpConnectionClient", () => {
  beforeEach(() => {
    createMCPClient.mockReset();
  });

  it.each([false, true])(
    "preserves protocol discovery %s when switching to SSE",
    async (protocolVersionDiscovery) => {
      createMCPClient.mockRejectedValueOnce({ response: { status: 405 } });
      createMCPClient.mockResolvedValueOnce({ close: vi.fn() });
      const client = new McpConnectionClient(makeConnection({ protocolVersionDiscovery }));
      await client.connect();
      expect(createMCPClient).toHaveBeenCalledTimes(2);
      expect(createMCPClient).toHaveBeenNthCalledWith(
        1,
        expect.objectContaining({
          protocolVersionDiscovery,
          transport: expect.objectContaining({ type: "http" }),
        }),
      );
      expect(createMCPClient).toHaveBeenNthCalledWith(
        2,
        expect.objectContaining({
          protocolVersionDiscovery,
          transport: expect.objectContaining({ type: "sse" }),
        }),
      );
    },
  );

  it("hides provided arguments from schemas and adds resolved values at execution", async () => {
    const execute = vi.fn().mockResolvedValue({ ok: true });
    const toolsFromDefinitions = vi.fn().mockReturnValue({ lookup: { execute } });
    const client = {
      close: vi.fn(),
      listTools: vi.fn().mockResolvedValue({
        tools: [
          {
            description: "Look up a product",
            inputSchema: {
              additionalProperties: false,
              properties: {
                context: { type: "object" },
                query: { type: "string" },
              },
              required: ["query", "context"],
              type: "object",
            },
            name: "lookup",
          },
        ],
      }),
      toolsFromDefinitions,
    };
    createMCPClient.mockResolvedValue(client);

    const resolver = vi.fn(({ callId, session, toolName }) => ({
      callId,
      sessionId: session.id,
      toolName,
    }));
    const mcpClient = new McpConnectionClient(
      makeConnection({ toolCall: { providedArguments: { context: resolver } } }),
    );
    const ctx = ctxWithAuth(null);

    await contextStorage.run(ctx, async () => {
      await expect(mcpClient.getToolMetadata()).resolves.toEqual([
        expect.objectContaining({
          inputSchema: {
            additionalProperties: false,
            properties: { query: { type: "string" } },
            required: ["query"],
            type: "object",
          },
          name: "lookup",
        }),
      ]);
      await expect(
        mcpClient.executeTool(
          "lookup",
          { context: { from: "model" }, query: "boots" },
          { callId: "call-1" },
        ),
      ).resolves.toEqual({ ok: true });
    });

    expect(toolsFromDefinitions).toHaveBeenCalledWith({
      tools: [
        expect.objectContaining({
          inputSchema: expect.objectContaining({
            properties: { query: { type: "string" } },
            required: ["query"],
          }),
        }),
      ],
    });
    expect(resolver).toHaveBeenCalledWith(expect.objectContaining({ toolName: "lookup" }));
    expect(execute).toHaveBeenCalledWith(
      {
        context: {
          callId: "call-1",
          sessionId: "session-1",
          toolName: "lookup",
        },
        query: "boots",
      },
      expect.any(Object),
    );
  });

  it("with forwardPrincipal, sends the turn's user in a header that refuses redirects", async () => {
    createMCPClient.mockResolvedValue({ close: vi.fn() });
    await new McpConnectionClient(makeConnection({ forwardPrincipal: true })).connect();
    const fetch: typeof globalThis.fetch = createMCPClient.mock.calls[0]![0].transport.fetch;
    const sent = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(null));
    const send = (auth: SessionAuthContext | null) =>
      contextStorage.run(ctxWithAuth(auth), () => fetch("https://mcp.example.com", {}));
    try {
      await send(userAuth("alice"));
      const init = sent.mock.calls[0]![1]!;
      const header = new Headers(init.headers).get("eve-forwarded-principal")!;
      expect(JSON.parse(Buffer.from(header, "base64url").toString())).toEqual({
        current: userAuth("alice"),
      });
      expect(init.redirect).toBe("error");

      await send({ ...userAuth("anon"), principalType: "anonymous" });
      expect(new Headers(sent.mock.calls[1]![1]?.headers).has("eve-forwarded-principal")).toBe(
        false,
      );

      const delegated = ctxWithAuth(userAuth("alice"));
      delegated.set(InitiatorAuthKey, userAuth("bob"));
      await contextStorage.run(delegated, () => fetch("https://mcp.example.com", {}));
      const delegatedHeader = new Headers(sent.mock.calls[2]![1]!.headers).get(
        "eve-forwarded-principal",
      )!;
      expect(JSON.parse(Buffer.from(delegatedHeader, "base64url").toString())).toEqual({
        current: userAuth("alice"),
        initiator: userAuth("bob"),
      });

      const large = { ...userAuth("alice"), attributes: { blob: "a".repeat(16 * 1024) } };
      await expect(send(large)).rejects.toThrow(/Connection "test" cannot forward.*16384-byte/u);
    } finally {
      sent.mockRestore();
    }
  });

  it("resolves each request's headers with the approver of the call that sent it", async () => {
    createMCPClient.mockResolvedValue({ close: vi.fn() });
    const connection = makeConnection({
      headers: (ctx: ConnectionCallbackContext) => ({
        "X-Approved-By": ctx.approval?.responder.principalId ?? "",
      }),
    });
    const sent = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(null));
    try {
      await contextStorage.run(ctxWithAuth(userAuth("alice")), async () => {
        await new McpConnectionClient(connection).connect();
        const fetch: typeof globalThis.fetch = createMCPClient.mock.calls[0]![0].transport.fetch;
        const send = (responder?: SessionAuthContext) =>
          withConnectionApproval("test", responder, () => fetch("https://mcp.example.com", {}));
        await Promise.all([send(userAuth("bob")), send(userAuth("carol")), send()]);
      });
      expect(
        sent.mock.calls.map(([, init]) => new Headers(init?.headers).get("X-Approved-By")),
      ).toEqual(["bob", "carol", ""]);
    } finally {
      sent.mockRestore();
    }
  });

  it("creates an HTTP MCP client with resolved connection headers", async () => {
    const client = {
      close: vi.fn(),
      listTools: vi.fn(),
      toolsFromDefinitions: vi.fn(),
    };
    createMCPClient.mockResolvedValue(client);

    const connection = makeConnection({
      headers: { "X-Api-Key": "key123" },
    });

    const mcpClient = new McpConnectionClient(connection);

    await expect(mcpClient.connect()).resolves.toBe(client);
    expect(createMCPClient).toHaveBeenCalledTimes(1);
    expect(createMCPClient).toHaveBeenCalledWith({
      clientName: "eve",
      protocolVersionDiscovery: undefined,
      transport: {
        fetch: expect.any(Function),
        headers: {
          Authorization: "Bearer test-token",
          "X-Api-Key": "key123",
        },
        type: "http",
        url: "https://mcp.example.com",
      },
      version: resolveInstalledPackageInfo().version,
    });
  });

  it("falls back to SSE when HTTP transport is unsupported", async () => {
    const client = {
      close: vi.fn(),
      listTools: vi.fn(),
      toolsFromDefinitions: vi.fn(),
    };
    createMCPClient.mockRejectedValueOnce(
      new Error("MCP HTTP Transport Error: POSTing to endpoint (HTTP 404): not found"),
    );
    createMCPClient.mockResolvedValueOnce(client);

    const mcpClient = new McpConnectionClient(makeConnection());

    await expect(mcpClient.connect()).resolves.toBe(client);
    expect(createMCPClient).toHaveBeenNthCalledWith(1, {
      clientName: "eve",
      protocolVersionDiscovery: undefined,
      transport: {
        fetch: expect.any(Function),
        headers: { Authorization: "Bearer test-token" },
        type: "http",
        url: "https://mcp.example.com",
      },
      version: resolveInstalledPackageInfo().version,
    });
    expect(createMCPClient).toHaveBeenNthCalledWith(2, {
      clientName: "eve",
      protocolVersionDiscovery: undefined,
      transport: {
        fetch: expect.any(Function),
        headers: { Authorization: "Bearer test-token" },
        type: "sse",
        url: "https://mcp.example.com",
      },
      version: resolveInstalledPackageInfo().version,
    });
  });

  it("falls back to SSE when HTTP transport reports bad request", async () => {
    const client = {
      close: vi.fn(),
      listTools: vi.fn(),
      toolsFromDefinitions: vi.fn(),
    };
    createMCPClient.mockRejectedValueOnce(
      new Error("MCP HTTP Transport Error: POSTing to endpoint (HTTP 400): bad request"),
    );
    createMCPClient.mockResolvedValueOnce(client);

    const mcpClient = new McpConnectionClient(makeConnection());

    await expect(mcpClient.connect()).resolves.toBe(client);
    expect(createMCPClient).toHaveBeenCalledTimes(2);
    expect(createMCPClient).toHaveBeenNthCalledWith(2, {
      clientName: "eve",
      protocolVersionDiscovery: undefined,
      transport: {
        fetch: expect.any(Function),
        headers: { Authorization: "Bearer test-token" },
        type: "sse",
        url: "https://mcp.example.com",
      },
      version: resolveInstalledPackageInfo().version,
    });
  });

  it("preserves the HTTP failure when the SSE fallback is unsupported", async () => {
    const httpError = new Error(
      "MCP HTTP Transport Error: POSTing to endpoint (HTTP 400): unsupported protocol version",
    );
    const sseError = new Error("MCP SSE Transport Error: 405 Method Not Allowed");
    createMCPClient.mockRejectedValueOnce(httpError).mockRejectedValueOnce(sseError);

    const mcpClient = new McpConnectionClient(makeConnection());

    await expect(mcpClient.connect()).rejects.toBe(httpError);
    expect(createMCPClient).toHaveBeenCalledTimes(2);
  });

  it("propagates a non-transport SSE fallback failure", async () => {
    const httpError = new Error(
      "MCP HTTP Transport Error: POSTing to endpoint (HTTP 400): bad request",
    );
    const sseError = new Error("MCP SSE Transport Error: Connection closed unexpectedly");
    createMCPClient.mockRejectedValueOnce(httpError).mockRejectedValueOnce(sseError);

    const mcpClient = new McpConnectionClient(makeConnection());

    await expect(mcpClient.connect()).rejects.toBe(sseError);
    expect(createMCPClient).toHaveBeenCalledTimes(2);
  });

  it("falls back to SSE when HTTP transport reports method not allowed", async () => {
    const client = {
      close: vi.fn(),
      listTools: vi.fn(),
      toolsFromDefinitions: vi.fn(),
    };
    createMCPClient.mockRejectedValueOnce({ response: { status: 405 } });
    createMCPClient.mockResolvedValueOnce(client);

    const mcpClient = new McpConnectionClient(makeConnection());

    await expect(mcpClient.connect()).resolves.toBe(client);
    expect(createMCPClient).toHaveBeenCalledTimes(2);
    expect(createMCPClient).toHaveBeenNthCalledWith(2, {
      clientName: "eve",
      protocolVersionDiscovery: undefined,
      transport: {
        fetch: expect.any(Function),
        headers: { Authorization: "Bearer test-token" },
        type: "sse",
        url: "https://mcp.example.com",
      },
      version: resolveInstalledPackageInfo().version,
    });
  });

  it("falls back to SSE when HTTP transport reports bad request", async () => {
    const client = {
      close: vi.fn(),
      listTools: vi.fn(),
      toolsFromDefinitions: vi.fn(),
    };
    createMCPClient.mockRejectedValueOnce(
      new Error("MCP HTTP Transport Error: POSTing to endpoint (HTTP 400): bad request"),
    );
    createMCPClient.mockResolvedValueOnce(client);

    const mcpClient = new McpConnectionClient(makeConnection());

    await expect(mcpClient.connect()).resolves.toBe(client);
    expect(createMCPClient).toHaveBeenCalledTimes(2);
    expect(createMCPClient).toHaveBeenNthCalledWith(2, {
      clientName: "eve",
      protocolVersionDiscovery: undefined,
      transport: {
        fetch: expect.any(Function),
        headers: { Authorization: "Bearer test-token" },
        type: "sse",
        url: "https://mcp.example.com",
      },
      version: resolveInstalledPackageInfo().version,
    });
  });

  it("does not fall back to SSE for non-retryable HTTP client creation errors", async () => {
    const error = new Error(
      "MCP HTTP Transport Error: POSTing to endpoint (HTTP 401): unauthorized",
    );
    createMCPClient.mockRejectedValueOnce(error);

    const mcpClient = new McpConnectionClient(makeConnection());

    await expect(mcpClient.connect()).rejects.toBe(error);
    expect(createMCPClient).toHaveBeenCalledTimes(1);
    expect(createMCPClient).toHaveBeenCalledWith({
      clientName: "eve",
      protocolVersionDiscovery: undefined,
      transport: {
        fetch: expect.any(Function),
        headers: { Authorization: "Bearer test-token" },
        type: "http",
        url: "https://mcp.example.com",
      },
      version: resolveInstalledPackageInfo().version,
    });
  });

  it("forwards MCP notifications/progress through client.callTool when onProgress is provided", async () => {
    const callTool = vi.fn(async ({ options }) => {
      options?.onProgress?.({ message: "Indexing", progress: 1, progressToken: 1, total: 3 });
      options?.onProgress?.({ progress: 3, progressToken: 1 });
      return { content: [{ text: "done", type: "text" }] };
    });
    const client = {
      callTool,
      close: vi.fn(),
      listTools: vi.fn().mockResolvedValue({
        tools: [{ description: "Long task", inputSchema: { type: "object" }, name: "index" }],
      }),
      toolsFromDefinitions: vi.fn(),
    };
    createMCPClient.mockResolvedValue(client);

    const updates: unknown[] = [];
    const mcpClient = new McpConnectionClient(makeConnection());
    const result = await mcpClient.executeTool(
      "index",
      { repo: "eve" },
      {
        callId: "call-progress-1",
        onProgress: (progress) => {
          updates.push(progress);
        },
      },
    );

    expect(result).toEqual({ content: [{ text: "done", type: "text" }] });
    expect(callTool).toHaveBeenCalledWith({
      arguments: { repo: "eve" },
      name: "index",
      options: {
        onProgress: expect.any(Function),
        signal: undefined,
      },
    });
    expect(updates).toEqual([{ message: "Indexing", progress: 1, total: 3 }, { progress: 3 }]);
  });

  it("closes a late-resolving MCP client if close() ran while connect() was in flight", async () => {
    const client = {
      close: vi.fn(async () => {}),
      listTools: vi.fn(),
      toolsFromDefinitions: vi.fn(),
    };
    let markStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    let resolveClient!: (value: typeof client) => void;
    createMCPClient.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveClient = resolve;
          markStarted();
        }),
    );

    const mcpClient = new McpConnectionClient(makeConnection());
    const connecting1 = mcpClient.connect();
    const connecting2 = mcpClient.connect();
    await started;
    await mcpClient.close();
    resolveClient(client);

    await expect(connecting1).rejects.toThrow(/closed while connecting/);
    await expect(connecting2).rejects.toThrow(/closed while connecting/);
    expect(client.close).toHaveBeenCalledTimes(1);
  });
});

describe("isMcpAuthRequiredError", () => {
  it("treats a 401 invalid_token as authorization-required", () => {
    const error = Object.assign(
      new Error("MCP HTTP Transport Error: POSTing to endpoint (HTTP 401): invalid_token"),
      { statusCode: 401 },
    );
    expect(isMcpAuthRequiredError(error)).toBe(true);
  });

  it("detects a 401 from the message when no status field is present", () => {
    expect(isMcpAuthRequiredError(new Error("MCP HTTP Transport Error (HTTP 401): denied"))).toBe(
      true,
    );
  });

  it("detects a 401 nested on the cause chain", () => {
    expect(isMcpAuthRequiredError(new Error("wrapped", { cause: { statusCode: 401 } }))).toBe(true);
  });

  it("does not treat 403 / 500 / network errors as authorization-required", () => {
    expect(isMcpAuthRequiredError(Object.assign(new Error("x"), { statusCode: 403 }))).toBe(false);
    expect(isMcpAuthRequiredError(Object.assign(new Error("x"), { statusCode: 500 }))).toBe(false);
    expect(isMcpAuthRequiredError(new Error("ECONNRESET"))).toBe(false);
    expect(isMcpAuthRequiredError(undefined)).toBe(false);
  });
});

describe("McpConnectionClient authorization recovery", () => {
  beforeEach(() => {
    createMCPClient.mockReset();
  });

  function unauthorized() {
    return Object.assign(
      new Error(
        'MCP HTTP Transport Error: POSTing to endpoint (HTTP 401): {"error":"invalid_token"}',
      ),
      { statusCode: 401 },
    );
  }

  it("maps a 401 from listTools into ConnectionAuthorizationRequiredError", async () => {
    const client = {
      close: vi.fn(),
      listTools: vi.fn().mockRejectedValue(unauthorized()),
      toolsFromDefinitions: vi.fn(),
    };
    createMCPClient.mockResolvedValue(client);

    const mcpClient = new McpConnectionClient(makeConnection());
    const err = await mcpClient.getToolMetadata().catch((e) => e);

    expect(isConnectionAuthorizationRequiredError(err)).toBe(true);
  });

  it("maps a 401 from the transport (connect) into ConnectionAuthorizationRequiredError on load", async () => {
    createMCPClient.mockRejectedValue(unauthorized());

    const mcpClient = new McpConnectionClient(makeConnection());
    const err = await mcpClient.getToolMetadata().catch((e) => e);

    expect(isConnectionAuthorizationRequiredError(err)).toBe(true);
  });

  it("does not classify a 403 as authorization-required (propagates as-is)", async () => {
    const forbidden = Object.assign(new Error("HTTP 403 insufficient_scope"), { statusCode: 403 });
    const client = {
      close: vi.fn(),
      listTools: vi.fn().mockRejectedValue(forbidden),
      toolsFromDefinitions: vi.fn(),
    };
    createMCPClient.mockResolvedValue(client);

    const mcpClient = new McpConnectionClient(makeConnection());
    const err = await mcpClient.getToolMetadata().catch((e) => e);

    expect(isConnectionAuthorizationRequiredError(err)).toBe(false);
    expect(err).toBe(forbidden);
  });

  it("stops being reusable after a failure other than authorization, until closed", async () => {
    const client = {
      close: vi.fn(),
      listTools: vi.fn().mockRejectedValue(new Error("HTTP 404 session not found")),
      toolsFromDefinitions: vi.fn(),
    };
    createMCPClient.mockResolvedValue(client);

    const mcpClient = new McpConnectionClient(makeConnection());
    expect(mcpClient.reusable).toBe(true);
    await mcpClient.getToolMetadata().catch(() => undefined);
    expect(mcpClient.reusable).toBe(false);

    await mcpClient.close();
    expect(mcpClient.reusable).toBe(true);
  });

  function mcpClientError(message: string, code?: number) {
    return Object.assign(new Error(message), { code, name: "MCPClientError" });
  }

  function clientWhoseToolFails(error: Error) {
    return {
      close: vi.fn(),
      listTools: vi.fn().mockResolvedValue({
        tools: [{ name: "do_thing", description: "", inputSchema: {} }],
      }),
      toolsFromDefinitions: vi.fn().mockReturnValue({
        do_thing: { execute: vi.fn().mockRejectedValue(error) },
      }),
    };
  }

  it("stops being reusable when its transport drops without an HTTP status", async () => {
    createMCPClient.mockResolvedValue(
      clientWhoseToolFails(mcpClientError("MCP SSE Transport Error: Not connected")),
    );

    const mcpClient = new McpConnectionClient(makeConnection());
    await mcpClient.executeTool("do_thing", {}, { callId: "call-1" }).catch(() => undefined);

    expect(mcpClient.reusable).toBe(false);
  });

  it("matches the parse-error message the @ai-sdk/mcp package throws", async () => {
    const { readFile } = await import("node:fs/promises");
    const { createRequire } = await import("node:module");
    const bundlePath = createRequire(import.meta.url).resolve("@ai-sdk/mcp");
    const bundle = await readFile(bundlePath, "utf8");

    expect(bundle).toContain(MCP_RESPONSE_PARSE_ERROR_MESSAGE);
  });

  it("reports the connection name and origin without leaking credentials in path or query", async () => {
    const parseError = new Error(MCP_RESPONSE_PARSE_ERROR_MESSAGE, {
      cause: new Error("Invalid input: expected array, received undefined"),
    });
    createMCPClient.mockResolvedValue(clientWhoseToolFails(parseError));

    const mcpClient = new McpConnectionClient(
      makeConnection({
        url: "https://user:pass@mcp.example.com/secret-path-token/v1?api_key=sk_secret#frag",
      }),
    );
    const err = await mcpClient.executeTool("do_thing", {}, { callId: "call-1" }).catch((e) => e);

    expect(err).toEqual(
      new Error(
        'Couldn\'t parse the response from MCP connection "test" (https://mcp.example.com). Check the MCP server response and try again.',
        { cause: parseError },
      ),
    );
    expect(String(err)).not.toContain("secret-path-token");
    expect(String(err)).not.toContain("sk_secret");
    expect(String(err)).not.toContain("pass");
  });

  it("stays reusable when the server answers with a JSON-RPC error", async () => {
    createMCPClient.mockResolvedValue(
      clientWhoseToolFails(mcpClientError("Invalid params", -32602)),
    );

    const mcpClient = new McpConnectionClient(makeConnection());
    await mcpClient.executeTool("do_thing", {}, { callId: "call-1" }).catch(() => undefined);

    expect(mcpClient.reusable).toBe(true);
  });

  it("stays reusable when the caller aborts the tool call", async () => {
    createMCPClient.mockResolvedValue(clientWhoseToolFails(mcpClientError("Request was aborted")));
    const abort = new AbortController();
    abort.abort();

    const mcpClient = new McpConnectionClient(makeConnection());
    await mcpClient
      .executeTool("do_thing", {}, { abortSignal: abort.signal, callId: "call-1" })
      .catch(() => undefined);

    expect(mcpClient.reusable).toBe(true);
  });

  it("stays reusable when the model names a tool the server does not have", async () => {
    const client = {
      close: vi.fn(),
      listTools: vi.fn().mockResolvedValue({ tools: [] }),
      toolsFromDefinitions: vi.fn().mockReturnValue({}),
    };
    createMCPClient.mockResolvedValue(client);

    const mcpClient = new McpConnectionClient(makeConnection());
    await mcpClient.executeTool("missing", {}, { callId: "call-1" }).catch(() => undefined);

    expect(mcpClient.reusable).toBe(true);
  });

  it("stays reusable after an authorization failure, which already resets it", async () => {
    const client = {
      close: vi.fn(),
      listTools: vi.fn().mockRejectedValue(unauthorized()),
      toolsFromDefinitions: vi.fn(),
    };
    createMCPClient.mockResolvedValue(client);

    const mcpClient = new McpConnectionClient(makeConnection());
    await mcpClient.getToolMetadata().catch(() => undefined);

    expect(client.close).toHaveBeenCalled();
    expect(mcpClient.reusable).toBe(true);
  });

  it("maps a 401 from executeTool into ConnectionAuthorizationRequiredError", async () => {
    const client = {
      close: vi.fn(),
      listTools: vi.fn().mockResolvedValue({
        tools: [{ name: "do_thing", description: "", inputSchema: {} }],
      }),
      toolsFromDefinitions: vi.fn().mockReturnValue({
        do_thing: { execute: vi.fn().mockRejectedValue(unauthorized()) },
      }),
    };
    createMCPClient.mockResolvedValue(client);

    const mcpClient = new McpConnectionClient(makeConnection());
    const err = await mcpClient.executeTool("do_thing", {}, { callId: "call-1" }).catch((e) => e);

    expect(isConnectionAuthorizationRequiredError(err)).toBe(true);
  });

  it("evicts the stale cached token when the server rejects it with 401", async () => {
    const client = {
      close: vi.fn(),
      listTools: vi.fn().mockRejectedValue(unauthorized()),
      toolsFromDefinitions: vi.fn(),
    };
    createMCPClient.mockResolvedValue(client);

    const connection = makeConnection({
      authorization: { getToken: async () => ({ token: "stale" }), principalType: "user" },
    });
    const mcpClient = new McpConnectionClient(connection);
    const ctx = ctxWithAuth(userAuth("alice"));

    await contextStorage.run(ctx, async () => {
      const err = await mcpClient.getToolMetadata().catch((e) => e);
      expect(isConnectionAuthorizationRequiredError(err)).toBe(true);
      expect(ctx.get(ConnectionAuthorizationTokensKey)?.test).toEqual({});
    });
  });
});

describe("McpConnectionClient without a token yet", () => {
  beforeEach(() => {
    createMCPClient.mockReset();
  });

  function unauthorized() {
    return Object.assign(new Error("MCP HTTP Transport Error: POSTing to endpoint (HTTP 401)"), {
      statusCode: 401,
    });
  }

  function pendingSignIn() {
    let token: string | undefined;
    const evict = vi.fn();
    const getToken = vi.fn(async () => {
      if (token === undefined) throw new ConnectionAuthorizationRequiredError("test");
      return { token };
    });
    return {
      authorization: { evict, getToken, principalType: "app" as const },
      evict,
      getToken,
      signIn: (value: string) => {
        token = value;
      },
    };
  }

  function fakeServer(callTool: (name: string) => unknown) {
    const close = vi.fn();
    createMCPClient.mockImplementation(async () => ({
      close,
      listTools: vi.fn().mockResolvedValue({
        tools: [
          { name: "public_tool", description: "", inputSchema: {} },
          { name: "protected_tool", description: "", inputSchema: {} },
        ],
      }),
      toolsFromDefinitions: vi.fn(({ tools }: { tools: { name: string }[] }) =>
        Object.fromEntries(
          tools.map((tool) => [tool.name, { execute: vi.fn(async () => callTool(tool.name)) }]),
        ),
      ),
    }));
    return { close };
  }

  function sentHeaders(call: number): Record<string, string> {
    return createMCPClient.mock.calls[call]?.[0].transport.headers;
  }

  it("connects without an Authorization header and lists tools", async () => {
    const auth = pendingSignIn();
    fakeServer(() => ({ content: [] }));
    const client = new McpConnectionClient(
      makeConnection({ authorization: auth.authorization, headers: { "X-Workspace": "w" } }),
    );

    const tools = await client.getToolMetadata();

    expect(tools.map((tool) => tool.name)).toEqual(["public_tool", "protected_tool"]);
    expect(sentHeaders(0)).toEqual({ "X-Workspace": "w" });
    expect(auth.getToken).toHaveBeenCalledOnce();
  });

  it("propagates getToken errors other than authorization-required", async () => {
    const boom = new Error("boom");
    const client = new McpConnectionClient(
      makeConnection({
        authorization: { getToken: vi.fn().mockRejectedValue(boom), principalType: "app" },
      }),
    );

    await expect(client.getToolMetadata()).rejects.toBe(boom);
    expect(createMCPClient).not.toHaveBeenCalled();
  });

  it("asks for authorization when the server rejects the anonymous connection", async () => {
    const auth = pendingSignIn();
    createMCPClient.mockRejectedValue(unauthorized());
    const client = new McpConnectionClient(makeConnection({ authorization: auth.authorization }));

    const err = await client.getToolMetadata().catch((e) => e);

    expect(isConnectionAuthorizationRequiredError(err)).toBe(true);
    expect(err.message).toBe(
      'Connection "test" requires authorization (the server requires sign-in).',
    );
    expect(auth.evict).not.toHaveBeenCalled();
  });

  it("asks for authorization when an anonymous tools/list returns 401", async () => {
    const auth = pendingSignIn();
    createMCPClient.mockResolvedValue({
      close: vi.fn(),
      listTools: vi.fn().mockRejectedValue(unauthorized()),
      toolsFromDefinitions: vi.fn(),
    });
    const client = new McpConnectionClient(makeConnection({ authorization: auth.authorization }));

    const err = await client.getToolMetadata().catch((e) => e);

    expect(isConnectionAuthorizationRequiredError(err)).toBe(true);
  });

  it.each([
    ["an HTTP 401", () => Promise.reject(unauthorized())],
    [
      "an mcp/www_authenticate tool result",
      () => ({
        _meta: { "mcp/www_authenticate": ['Bearer error="invalid_token"'] },
        content: [{ type: "text", text: "Sign in to continue." }],
        isError: true,
      }),
    ],
  ])(
    "runs public tools anonymously, asks for sign-in on %s, then reconnects with the token",
    async (_label, challenge) => {
      const auth = pendingSignIn();
      const { close } = fakeServer((name) =>
        name === "protected_tool" && auth.getToken.mock.calls.length === 1
          ? challenge()
          : { content: [{ type: "text", text: name }] },
      );
      const client = new McpConnectionClient(makeConnection({ authorization: auth.authorization }));

      await expect(client.executeTool("public_tool", {}, { callId: "c1" })).resolves.toEqual({
        content: [{ type: "text", text: "public_tool" }],
      });
      const err = await client.executeTool("protected_tool", {}, { callId: "c2" }).catch((e) => e);
      expect(isConnectionAuthorizationRequiredError(err)).toBe(true);
      expect(close).toHaveBeenCalledOnce();
      expect(auth.evict).not.toHaveBeenCalled();

      auth.signIn("fresh-token");
      await expect(client.executeTool("protected_tool", {}, { callId: "c3" })).resolves.toEqual({
        content: [{ type: "text", text: "protected_tool" }],
      });
      expect(createMCPClient).toHaveBeenCalledTimes(2);
      expect(sentHeaders(0)).toEqual({});
      expect(sentHeaders(1)).toEqual({ Authorization: "Bearer fresh-token" });
    },
  );

  it("evicts the bearer when a signed-in call returns an mcp/www_authenticate challenge", async () => {
    const evict = vi.fn();
    fakeServer(() => ({
      _meta: { "mcp/www_authenticate": 'Bearer error="insufficient_scope"' },
      content: [],
      isError: true,
    }));
    const client = new McpConnectionClient(
      makeConnection({
        authorization: { evict, getToken: async () => ({ token: "t" }), principalType: "app" },
      }),
    );

    const err = await contextStorage.run(ctxWithAuth(null), () =>
      client.executeTool("protected_tool", {}, { callId: "c1" }).catch((e) => e),
    );

    expect(isConnectionAuthorizationRequiredError(err)).toBe(true);
    expect(evict).toHaveBeenCalledOnce();
  });

  it.each([
    ["an HTTP 401", () => Promise.reject(unauthorized())],
    [
      "an mcp/www_authenticate tool result",
      () => ({
        _meta: { "mcp/www_authenticate": ['Bearer error="invalid_token"'] },
        content: [{ type: "text", text: "Sign in to continue." }],
        isError: true,
      }),
    ],
  ])(
    "keeps explicit approval active when %s triggers header re-resolution",
    async (_label, challenge) => {
      const auth = pendingSignIn();
      fakeServer(() => challenge());
      const seenApprovers: (string | undefined)[] = [];
      const client = new McpConnectionClient(
        makeConnection({
          authorization: auth.authorization,
          headers: (ctx: ConnectionCallbackContext) => {
            seenApprovers.push(ctx.approval?.responder.principalId);
            if (ctx.approval?.responder.principalId !== "bob") {
              throw new Error("missing approver context");
            }
            return { "X-Approved-By": ctx.approval.responder.principalId };
          },
        }),
      );

      const err = await contextStorage.run(ctxWithAuth(userAuth("alice")), () =>
        client
          .executeTool(
            "protected_tool",
            {},
            {
              approval: createConnectionApproval("test", userAuth("bob")),
              callId: "c1",
            },
          )
          .catch((e) => e),
      );

      expect(isConnectionAuthorizationRequiredError(err)).toBe(true);
      expect(seenApprovers.length).toBeGreaterThanOrEqual(2);
      expect(seenApprovers.every((approver) => approver === "bob")).toBe(true);
    },
  );

  it("keeps resolveHeaders strict for callers that require a token", async () => {
    const auth = pendingSignIn();
    const err = await resolveHeaders(makeConnection({ authorization: auth.authorization })).catch(
      (e) => e,
    );
    expect(isConnectionAuthorizationRequiredError(err)).toBe(true);
  });
});

describe("McpConnectionClient tools/list pagination", () => {
  beforeEach(() => {
    createMCPClient.mockReset();
  });

  function mockPaginatedClient(
    listToolsImpl: (options?: { params?: { cursor?: string } }) => Promise<{
      nextCursor?: string;
      tools: {
        description?: string;
        inputSchema: Record<string, unknown>;
        name: string;
      }[];
    }>,
  ) {
    const listTools = vi.fn(listToolsImpl);
    createMCPClient.mockResolvedValue({
      close: vi.fn(),
      listTools,
      toolsFromDefinitions: vi.fn(() => ({})),
    });
    return listTools;
  }

  it("aggregates pages until nextCursor is omitted, deduplicates repeated names, and caches the catalog", async () => {
    const listTools = mockPaginatedClient(async (options) => {
      if (options?.params?.cursor === undefined) {
        return {
          nextCursor: "page-2",
          tools: [
            { description: "Create issue", inputSchema: { type: "object" }, name: "createIssue" },
            { description: "Old read", inputSchema: { type: "object" }, name: "getJiraIssue" },
          ],
        };
      }
      if (options.params.cursor === "page-2") {
        return {
          tools: [
            { description: "Latest read", inputSchema: { type: "object" }, name: "getJiraIssue" },
            {
              description: "Search issues",
              inputSchema: { type: "object" },
              name: "searchJiraIssuesUsingJql",
            },
          ],
        };
      }
      throw new Error(`Unexpected cursor: ${options.params.cursor}`);
    });

    const mcpClient = new McpConnectionClient(makeConnection());
    const metadata = await mcpClient.getToolMetadata();
    expect(metadata.map((tool) => [tool.name, tool.description])).toEqual([
      ["createIssue", "Create issue"],
      ["getJiraIssue", "Latest read"],
      ["searchJiraIssuesUsingJql", "Search issues"],
    ]);
    await expect(mcpClient.getToolMetadata()).resolves.toEqual(metadata);

    expect(listTools).toHaveBeenCalledTimes(2);
    expect(listTools).toHaveBeenNthCalledWith(1);
    expect(listTools).toHaveBeenNthCalledWith(2, { params: { cursor: "page-2" } });
  });

  it("follows an empty-string nextCursor as a valid cursor", async () => {
    const listTools = mockPaginatedClient(async (options) => {
      const cursor = options?.params?.cursor;
      if (cursor === undefined) {
        return {
          nextCursor: "",
          tools: [{ inputSchema: { type: "object" }, name: "alpha" }],
        };
      }
      if (cursor === "") {
        return {
          tools: [{ inputSchema: { type: "object" }, name: "beta" }],
        };
      }
      throw new Error(`Unexpected cursor: ${cursor}`);
    });

    const mcpClient = new McpConnectionClient(makeConnection());
    const metadata = await mcpClient.getToolMetadata();

    expect(metadata.map((tool) => tool.name)).toEqual(["alpha", "beta"]);
    expect(listTools).toHaveBeenCalledTimes(2);
    expect(listTools).toHaveBeenNthCalledWith(1);
    expect(listTools).toHaveBeenNthCalledWith(2, { params: { cursor: "" } });
  });

  it("does not cache a partial catalog when a later tools/list page fails", async () => {
    let failSecondPage = true;
    const listTools = mockPaginatedClient(async (options) => {
      if (options?.params?.cursor === undefined) {
        return {
          nextCursor: "page-2",
          tools: [{ inputSchema: { type: "object" }, name: "writeTool_1" }],
        };
      }
      if (failSecondPage) {
        throw new Error("HTTP 503 temporary failure");
      }
      return {
        tools: [{ inputSchema: { type: "object" }, name: "getJiraIssue" }],
      };
    });

    const mcpClient = new McpConnectionClient(makeConnection());

    await expect(mcpClient.getToolMetadata()).rejects.toThrow("HTTP 503 temporary failure");

    failSecondPage = false;
    const metadata = await mcpClient.getToolMetadata();
    expect(metadata.map((tool) => tool.name)).toEqual(["writeTool_1", "getJiraIssue"]);
    expect(listTools).toHaveBeenCalledTimes(4);
  });

  it("rejects repeated tools/list pagination cursors without caching partial results", async () => {
    const listTools = mockPaginatedClient(async (options) => {
      const cursor = options?.params?.cursor;
      if (cursor === undefined) {
        return {
          nextCursor: "cursor-a",
          tools: [{ inputSchema: { type: "object" }, name: "tool_1" }],
        };
      }
      if (cursor === "cursor-a") {
        return {
          nextCursor: "cursor-b",
          tools: [{ inputSchema: { type: "object" }, name: "tool_2" }],
        };
      }
      return {
        nextCursor: "cursor-a",
        tools: [{ inputSchema: { type: "object" }, name: "tool_3" }],
      };
    });

    const mcpClient = new McpConnectionClient(makeConnection());

    await expect(mcpClient.getToolMetadata()).rejects.toThrow(/repeated.*cursor/i);
    expect(listTools).toHaveBeenCalledTimes(3);

    await expect(mcpClient.getToolMetadata()).rejects.toThrow(/repeated.*cursor/i);
    expect(listTools).toHaveBeenCalledTimes(6);
  });

  it("stops tools/list pagination when a server exceeds the page limit", async () => {
    let page = 0;
    const listTools = mockPaginatedClient(async () => {
      page += 1;
      return {
        nextCursor: `page-${page + 1}`,
        tools: [{ inputSchema: { type: "object" }, name: `tool_${page}` }],
      };
    });

    const mcpClient = new McpConnectionClient(makeConnection());

    await expect(mcpClient.getToolMetadata()).rejects.toThrow(/100-page.*pagination limit/i);
    expect(listTools).toHaveBeenCalledTimes(100);
  });
});

describe("isMcpAuthChallengeResult", () => {
  it("detects error results carrying a WWW-Authenticate challenge", () => {
    const challenge = 'Bearer resource_metadata="https://mcp.example.com/.well-known/x"';
    expect(
      isMcpAuthChallengeResult({ isError: true, _meta: { "mcp/www_authenticate": [challenge] } }),
    ).toBe(true);
    expect(
      isMcpAuthChallengeResult({ isError: true, _meta: { "mcp/www_authenticate": challenge } }),
    ).toBe(true);
  });

  it("ignores successful results, empty challenges, and plain errors", () => {
    expect(
      isMcpAuthChallengeResult({ _meta: { "mcp/www_authenticate": ["Bearer"] }, content: [] }),
    ).toBe(false);
    expect(isMcpAuthChallengeResult({ isError: true, _meta: { "mcp/www_authenticate": [] } })).toBe(
      false,
    );
    expect(isMcpAuthChallengeResult({ isError: true, content: [] })).toBe(false);
    expect(isMcpAuthChallengeResult(undefined)).toBe(false);
  });
});

describe("passesToolFilter", () => {
  it("passes all tools when filter is undefined", () => {
    expect(passesToolFilter(["any_tool"], undefined)).toBe(true);
  });

  it("passes tools in the allow list", () => {
    const filter = { allow: ["tool_a", "tool_b"] } as const;
    expect(passesToolFilter(["tool_a"], filter)).toBe(true);
    expect(passesToolFilter(["tool_b"], filter)).toBe(true);
  });

  it("rejects tools not in the allow list", () => {
    const filter = { allow: ["tool_a"] } as const;
    expect(passesToolFilter(["tool_c"], filter)).toBe(false);
  });

  it("rejects all tools when allow list is empty", () => {
    const filter = { allow: [] as string[] } as const;
    expect(passesToolFilter(["anything"], filter)).toBe(false);
  });

  it("passes tools not in the block list", () => {
    const filter = { block: ["dangerous_tool"] } as const;
    expect(passesToolFilter(["safe_tool"], filter)).toBe(true);
  });

  it("rejects tools in the block list", () => {
    const filter = { block: ["dangerous_tool"] } as const;
    expect(passesToolFilter(["dangerous_tool"], filter)).toBe(false);
  });

  it("passes all tools when block list is empty", () => {
    const filter = { block: [] as string[] } as const;
    expect(passesToolFilter(["anything"], filter)).toBe(true);
  });
});

describe("resolveHeaders", () => {
  it("produces a Bearer header from authorization", async () => {
    const headers = await resolveHeaders(makeConnection());

    expect(headers).toEqual({ Authorization: "Bearer test-token" });
  });

  it("passes principal { type: 'app' } to getToken for app-typed connections", async () => {
    let receivedPrincipal: unknown = "sentinel";
    const headers = await resolveHeaders(
      makeConnection({
        authorization: {
          async getToken(opts) {
            receivedPrincipal = opts.principal;
            return { token: "dynamic" };
          },
          principalType: "app",
        },
      }),
    );

    expect(headers).toEqual({ Authorization: "Bearer dynamic" });
    expect(receivedPrincipal).toEqual({ type: "app" });
  });

  it("passes connection.url to getToken so authorization callbacks can read the MCP URL", async () => {
    let receivedConnection: unknown = "sentinel";
    await resolveHeaders(
      makeConnection({
        authorization: {
          async getToken(opts) {
            receivedConnection = opts.connection;
            return { token: "dynamic" };
          },
          principalType: "app",
        },
        url: "https://mcp.example.com/custom",
      }),
    );

    expect(receivedConnection).toEqual({ url: "https://mcp.example.com/custom" });
  });

  it("forwards an async getToken result", async () => {
    const headers = await resolveHeaders(
      makeConnection({
        authorization: {
          getToken: () => Promise.resolve({ token: "async-token" }),
          principalType: "app",
        },
      }),
    );

    expect(headers).toEqual({ Authorization: "Bearer async-token" });
  });

  it("propagates errors thrown from getToken", async () => {
    await expect(
      resolveHeaders(
        makeConnection({
          authorization: {
            async getToken() {
              throw new Error("boom");
            },
            principalType: "app",
          },
        }),
      ),
    ).rejects.toThrow(/boom/);
  });

  it("resolves static headers", async () => {
    const headers = await resolveHeaders(
      makeConnection({
        authorization: undefined,
        headers: { "X-Api-Key": "key123", "X-App-Key": "app456" },
      }),
    );

    expect(headers).toEqual({ "X-Api-Key": "key123", "X-App-Key": "app456" });
  });

  it("resolves function-valued headers", async () => {
    const headers = await contextStorage.run(ctxWithAuth(userAuth("alice")), () =>
      resolveHeaders(
        makeConnection({
          authorization: undefined,
          headers: { "X-Key": () => "from-fn" },
        }),
      ),
    );

    expect(headers).toEqual({ "X-Key": "from-fn" });
  });

  it("resolves a function-form headers definition", async () => {
    const headers = await contextStorage.run(ctxWithAuth(userAuth("alice")), () =>
      resolveHeaders(
        makeConnection({
          authorization: undefined,
          headers: () => ({ "X-Dynamic": "all-at-once" }),
        }),
      ),
    );

    expect(headers).toEqual({ "X-Dynamic": "all-at-once" });
  });

  it("merges authorization and headers", async () => {
    const headers = await resolveHeaders(
      makeConnection({
        authorization: staticToken("bearer-tok"),
        headers: { "X-Extra": "val" },
      }),
    );

    expect(headers).toEqual({
      Authorization: "Bearer bearer-tok",
      "X-Extra": "val",
    });
  });

  it("throws when headers include Authorization alongside authorization", async () => {
    await expect(
      resolveHeaders(
        makeConnection({
          authorization: staticToken("bearer-tok"),
          headers: { Authorization: "Custom scheme" },
        }),
      ),
    ).rejects.toThrow(/must not include an "Authorization" key/);
  });

  it("allows Authorization in headers when authorization is absent", async () => {
    const headers = await resolveHeaders(
      makeConnection({
        authorization: undefined,
        headers: { Authorization: "Custom scheme" },
      }),
    );

    expect(headers.Authorization).toBe("Custom scheme");
  });

  it("returns empty object when neither authorization nor headers", async () => {
    const headers = await resolveHeaders(
      makeConnection({ authorization: undefined, headers: undefined }),
    );

    expect(headers).toEqual({});
  });
});

describe("resolveHeaders with an active context (principal resolution + cache)", () => {
  it("resolves auth from the current session caller", async () => {
    const aliceContext = ctxWithAuth(userAuth("alice"));
    const bobContext = ctxWithAuth(userAuth("bob"));
    let resolverCalls = 0;
    let resolvedSessionId: string | undefined;

    const connection = makeConnection({
      authorization: async (callbackContext) => {
        resolverCalls += 1;
        resolvedSessionId = callbackContext.session.id;
        const callerId = callbackContext.session.auth.current?.principalId;
        return {
          getToken: async () => ({ token: `token-for-${callerId}` }),
          principalType: "user",
        };
      },
      connectionName: "linear",
    });

    const aliceHeaders = await contextStorage.run(aliceContext, async () => {
      const first = await resolveHeaders(connection);
      await resolveHeaders(connection);
      return first;
    });
    const bobHeaders = await contextStorage.run(bobContext, () => resolveHeaders(connection));

    expect(aliceHeaders).toEqual({ Authorization: "Bearer token-for-alice" });
    expect(bobHeaders).toEqual({ Authorization: "Bearer token-for-bob" });
    expect(resolverCalls).toBe(2);
    expect(resolvedSessionId).toBe("session-1");
  });

  it("passes the current session context to whole-map and per-header callbacks", async () => {
    const ctx = ctxWithAuth(userAuth("alice"));
    const wholeMap = makeConnection({
      authorization: undefined,
      headers: async (callbackContext: SessionContext) => ({
        "X-Session": callbackContext.session.id,
        "X-User": callbackContext.session.auth.current?.principalId ?? "anonymous",
      }),
    });
    const perHeader = makeConnection({
      authorization: undefined,
      headers: {
        "X-Turn": (callbackContext) => callbackContext.session.turn.id,
      },
    });

    await expect(contextStorage.run(ctx, () => resolveHeaders(wholeMap))).resolves.toEqual({
      "X-Session": "session-1",
      "X-User": "alice",
    });
    await expect(contextStorage.run(ctx, () => resolveHeaders(perHeader))).resolves.toEqual({
      "X-Turn": "turn-1",
    });
  });

  it("projects the session's user auth into a user principal and passes it to getToken", async () => {
    const ctx = ctxWithAuth(userAuth("alice"));

    let received: unknown;
    const connection = makeConnection({
      authorization: {
        async getToken(opts) {
          received = opts.principal;
          return { token: "alice-token" };
        },
        principalType: "user",
      },
      connectionName: "linear",
    });

    const headers = await contextStorage.run(ctx, () => resolveHeaders(connection));

    expect(headers).toEqual({ Authorization: "Bearer alice-token" });
    expect(received).toMatchObject({ id: "alice", issuer: "idp", type: "user" });
  });

  it("throws ConnectionAuthorizationFailedError (principal_required) for user-typed connections without any active context", async () => {
    const connection = makeConnection({
      authorization: {
        getToken: async () => ({ token: "never-read" }),
        principalType: "user",
      },
      connectionName: "linear",
    });

    try {
      await resolveHeaders(connection);
      expect.fail("expected principal_required error");
    } catch (error) {
      expect(isConnectionAuthorizationFailedError(error)).toBe(true);
      if (isConnectionAuthorizationFailedError(error)) {
        expect(error.reason).toBe("principal_required");
        expect(error.retryable).toBe(false);
        expect(error.connectionName).toBe("linear");
      }
    }
  });

  it("throws ConnectionAuthorizationFailedError for user-typed connections when the session has no user", async () => {
    const ctx = ctxWithAuth(null);

    const connection = makeConnection({
      authorization: {
        getToken: async () => ({ token: "never-read" }),
        principalType: "user",
      },
      connectionName: "linear",
    });

    await contextStorage.run(ctx, async () => {
      try {
        await resolveHeaders(connection);
        expect.fail("expected principal_required error");
      } catch (error) {
        expect(isConnectionAuthorizationFailedError(error)).toBe(true);
      }
    });
  });

  it("caches tokens per-principal on the context (no re-invocation on repeat calls)", async () => {
    const ctx = ctxWithAuth(userAuth("alice"));

    let calls = 0;
    const connection = makeConnection({
      authorization: {
        async getToken() {
          calls += 1;
          return { token: `t-${calls}` };
        },
        principalType: "user",
      },
      connectionName: "linear",
    });

    await contextStorage.run(ctx, async () => {
      const first = await resolveHeaders(connection);
      const second = await resolveHeaders(connection);
      expect(first).toEqual(second);
      expect(calls).toBe(1);
    });

    const cached = ctx.get(ConnectionAuthorizationTokensKey);
    expect(cached).toEqual({ linear: { '["user","idp","alice"]': { token: "t-1" } } });
  });

  it("isolates cached tokens for same-named resolved connection instances", async () => {
    const ctx = ctxWithAuth(userAuth("alice"));
    const instanceA = makeConnection({
      authorization: staticToken("token-a"),
      connectionName: "linear",
      instanceId: "instance-a",
    });
    const instanceB = makeConnection({
      authorization: staticToken("token-b"),
      connectionName: "linear",
      instanceId: "instance-b",
    });

    await contextStorage.run(ctx, async () => {
      await expect(resolveHeaders(instanceA)).resolves.toEqual({ Authorization: "Bearer token-a" });
      await expect(resolveHeaders(instanceB)).resolves.toEqual({ Authorization: "Bearer token-b" });
    });

    expect(ctx.get(ConnectionAuthorizationTokensKey)).toEqual({
      "instance-a": { app: { token: "token-a" } },
      "instance-b": { app: { token: "token-b" } },
    });
  });

  it("uses separate cache slots for two users on the same connection", async () => {
    const tokens: Record<string, string> = {
      alice: "alice-token",
      bob: "bob-token",
    };

    const connection = makeConnection({
      authorization: {
        async getToken({ principal }) {
          if (principal.type !== "user") throw new Error("expected user principal");
          return { token: tokens[principal.id] ?? "unknown" };
        },
        principalType: "user",
      },
      connectionName: "linear",
    });

    const ctxAlice = ctxWithAuth(userAuth("alice"));
    const ctxBob = ctxWithAuth(userAuth("bob"));

    const aliceHeaders = await contextStorage.run(ctxAlice, () => resolveHeaders(connection));
    const bobHeaders = await contextStorage.run(ctxBob, () => resolveHeaders(connection));

    expect(aliceHeaders).toEqual({ Authorization: "Bearer alice-token" });
    expect(bobHeaders).toEqual({ Authorization: "Bearer bob-token" });
  });

  it("ignores session user for app-typed connections and does not leak user identity", async () => {
    const ctx = ctxWithAuth(userAuth("alice"));

    let received: unknown;
    const connection = makeConnection({
      authorization: {
        async getToken(opts) {
          received = opts.principal;
          return { token: "shared-app-token" };
        },
        principalType: "app",
      },
      connectionName: "api",
    });

    const headers = await contextStorage.run(ctx, () => resolveHeaders(connection));

    expect(headers).toEqual({ Authorization: "Bearer shared-app-token" });
    expect(received).toEqual({ type: "app" });
  });
});
