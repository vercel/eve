import { afterEach, describe, expect, it, vi } from "vitest";

import { ContextContainer, contextStorage } from "#context/container.js";
import { AuthKey, SessionKey, SteeredByKey, type Session } from "#context/keys.js";
import { deserializeContext, serializeContext } from "#context/serialize.js";
import { DefinitionsStateKey } from "#definitions/state.js";
import { withModelCall } from "#runtime/connections/identity-hold.js";
import {
  invalidateCachedMcpToolMetadata,
  McpToolCatalogCache,
  McpToolCatalogKey,
  readCachedMcpToolMetadata,
  writeCachedMcpToolMetadata,
} from "#runtime/connections/mcp-tool-catalog-cache.js";
import { McpConnectionClient } from "#runtime/connections/mcp-client.js";
import type { ResolvedConnectionDefinition } from "#runtime/types.js";
import type { ConnectionToolMetadata } from "#shared/connection-types.js";
import {
  ConnectionAuthorizationFailedError,
  ConnectionAuthorizationRequiredError,
  isConnectionAuthorizationRequiredError,
} from "#connections/errors.js";
import { PendingAuthorizationResultKey } from "#harness/authorization.js";
import { completeConnectionSignIn } from "#execution/catalog/connection-auth.js";
import type { ConnectionRegistry } from "#runtime/connections/registry-types.js";
import { defineInteractiveAuthorization } from "#shared/connection-types.js";

function makeSession(
  overrides: {
    readonly principalId?: string;
    readonly sessionId?: string;
    readonly turn?: number;
  } = {},
): Session {
  const auth = {
    attributes: { email: `${overrides.principalId ?? "alice"}@example.com` },
    authenticator: "slack",
    principalId: overrides.principalId ?? "alice",
    principalType: "user" as const,
  };
  return {
    auth: { current: auth, initiator: auth },
    sessionId: overrides.sessionId ?? "session-1",
    turn: { id: `turn_${overrides.turn ?? 1}`, sequence: overrides.turn ?? 1 },
  };
}

function makeContext(
  session: Session = makeSession(),
  options: { readonly revision?: string; readonly steeredBy?: boolean } = {},
): ContextContainer {
  const ctx = new ContextContainer();
  ctx.set(AuthKey, session.auth.current);
  ctx.setVirtualContext(SessionKey, session);
  if (options.revision !== undefined) {
    ctx.set(DefinitionsStateKey, { latest: {}, revision: options.revision, slots: {} });
  }
  if (options.steeredBy === true) {
    ctx.set(SteeredByKey, [
      {
        attributes: {},
        authenticator: "slack",
        principalId: "mallory",
        principalType: "user",
      },
    ]);
  }
  return ctx;
}

function makeConnection(
  overrides: Partial<ResolvedConnectionDefinition> = {},
): ResolvedConnectionDefinition {
  return {
    connectionName: "notion",
    description: "Notion MCP",
    instanceId: "connection:notion-1",
    logicalPath: "agent/connections/notion.ts",
    protocol: "mcp",
    sourceId: "connections/notion",
    sourceKind: "module",
    url: "https://mcp.notion.example/mcp",
    ...overrides,
  };
}

const SAMPLE_TOOLS: readonly ConnectionToolMetadata[] = [
  {
    description: "Search Notion pages",
    inputSchema: {
      properties: { query: { type: "string" } },
      required: ["query"],
      type: "object",
    },
    name: "notion-search",
  },
];

describe("McpToolCatalogCache", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("expires entries after ttlMs and evicts least-recently-used entries over maxEntries", () => {
    let now = 1_000;
    const cache = new McpToolCatalogCache({ maxEntries: 2, now: () => now, ttlMs: 500 });

    cache.set("a", SAMPLE_TOOLS);
    cache.set("b", SAMPLE_TOOLS);
    expect(cache.get("a")).toEqual(SAMPLE_TOOLS);

    cache.set("c", SAMPLE_TOOLS);
    expect(cache.get("b")).toBeUndefined();
    expect(cache.get("a")).toEqual(SAMPLE_TOOLS);
    expect(cache.get("c")).toEqual(SAMPLE_TOOLS);

    now += 500;
    expect(cache.get("a")).toBeUndefined();
    expect(cache.size).toBe(1);
  });

  it("shares public/app-scoped schemas across sessions and turns, and isolates by revision", async () => {
    const cache = new McpToolCatalogCache();
    const connection = makeConnection({
      authorization: { getToken: async () => ({ token: "app-token" }), principalType: "app" },
    });

    await contextStorage.run(
      makeContext(makeSession({ principalId: "alice", sessionId: "s1", turn: 1 }), {
        revision: "rev-1",
      }),
      () => writeCachedMcpToolMetadata(cache, connection, SAMPLE_TOOLS),
    );

    const hitDifferentUser = await contextStorage.run(
      makeContext(makeSession({ principalId: "bob", sessionId: "s2", turn: 3 }), {
        revision: "rev-1",
      }),
      () => readCachedMcpToolMetadata(cache, connection),
    );
    expect(hitDifferentUser).toEqual(SAMPLE_TOOLS);

    const missNewRevision = await contextStorage.run(
      makeContext(makeSession({ principalId: "alice", sessionId: "s1", turn: 2 }), {
        revision: "rev-2",
      }),
      () => readCachedMcpToolMetadata(cache, connection),
    );
    expect(missNewRevision).toBeUndefined();
  });

  it("isolates user-scoped connections by principal and enforces caller identity checks", async () => {
    const cache = new McpToolCatalogCache();
    const connection = makeConnection({
      authorization: { getToken: async () => ({ token: "u-token" }), principalType: "user" },
    });

    await contextStorage.run(
      makeContext(makeSession({ principalId: "alice", sessionId: "s1", turn: 1 })),
      () => writeCachedMcpToolMetadata(cache, connection, SAMPLE_TOOLS),
    );

    const sameUserNextSession = await contextStorage.run(
      makeContext(makeSession({ principalId: "alice", sessionId: "s2", turn: 2 })),
      () => readCachedMcpToolMetadata(cache, connection),
    );
    expect(sameUserNextSession).toEqual(SAMPLE_TOOLS);

    const otherUser = await contextStorage.run(
      makeContext(makeSession({ principalId: "bob", sessionId: "s3", turn: 1 })),
      () => readCachedMcpToolMetadata(cache, connection),
    );
    expect(otherUser).toBeUndefined();

    const steeredCtx = makeContext(makeSession({ principalId: "alice" }), { steeredBy: true });
    await expect(
      contextStorage.run(steeredCtx, () =>
        withModelCall(() => readCachedMcpToolMetadata(cache, connection)),
      ),
    ).rejects.toThrow(ConnectionAuthorizationFailedError);

    const unauthenticatedCtx = new ContextContainer();
    unauthenticatedCtx.set(AuthKey, null);
    unauthenticatedCtx.setVirtualContext(SessionKey, {
      auth: { current: null, initiator: null },
      sessionId: "s4",
      turn: { id: "turn_1", sequence: 1 },
    });
    await expect(
      contextStorage.run(unauthenticatedCtx, () => readCachedMcpToolMetadata(cache, connection)),
    ).rejects.toThrow(ConnectionAuthorizationFailedError);
  });

  it("isolates dynamic headers, forwardPrincipal, providedArguments, and static headers", async () => {
    const cache = new McpToolCatalogCache();
    const withDynamicHeaders = makeConnection({
      headers: () => ({ "X-Tenant": "t1" }),
    });

    await contextStorage.run(makeContext(makeSession({ sessionId: "s1" })), () =>
      writeCachedMcpToolMetadata(cache, withDynamicHeaders, SAMPLE_TOOLS),
    );
    expect(
      await contextStorage.run(makeContext(makeSession({ sessionId: "s1", turn: 2 })), () =>
        readCachedMcpToolMetadata(cache, withDynamicHeaders),
      ),
    ).toEqual(SAMPLE_TOOLS);
    expect(
      await contextStorage.run(makeContext(makeSession({ sessionId: "s2" })), () =>
        readCachedMcpToolMetadata(cache, withDynamicHeaders),
      ),
    ).toBeUndefined();

    const withStaticSecret = makeConnection({
      headers: { "X-Api-Key": "super-secret-value-123" },
    });
    const ctx = makeContext(makeSession({ sessionId: "s1" }));
    await contextStorage.run(ctx, () =>
      writeCachedMcpToolMetadata(cache, withStaticSecret, SAMPLE_TOOLS),
    );
    const serializedCatalog = JSON.stringify(serializeContext(ctx)[McpToolCatalogKey.name]);
    expect(serializedCatalog).not.toContain("super-secret-value-123");
    expect(serializedCatalog).not.toContain("alice@example.com");

    const changedHeaderNames = makeConnection({
      headers: { "X-Workspace-Id": "ws-1" },
    });
    expect(
      await contextStorage.run(ctx, () => readCachedMcpToolMetadata(cache, changedHeaderNames)),
    ).toBeUndefined();

    const changedProvidedArgs = makeConnection({
      headers: { "X-Api-Key": "super-secret-value-123" },
      toolCall: { providedArguments: { workspaceId: () => "w1" } },
    });
    expect(
      await contextStorage.run(ctx, () => readCachedMcpToolMetadata(cache, changedProvidedArgs)),
    ).toBeUndefined();
  });

  it("persists schemas through serialized session context for cold instances and supports invalidation", async () => {
    const instanceACache = new McpToolCatalogCache();
    const instanceBCache = new McpToolCatalogCache();
    const connection = makeConnection();
    const session = makeSession({ sessionId: "s-durable", turn: 1 });
    const ctxA = makeContext(session, { revision: "rev-1" });

    await contextStorage.run(ctxA, () =>
      writeCachedMcpToolMetadata(instanceACache, connection, SAMPLE_TOOLS),
    );

    const serialized = serializeContext(ctxA);
    expect(serialized[McpToolCatalogKey.name]).toBeDefined();

    const ctxB = await deserializeContext(serialized);
    ctxB.setVirtualContext(SessionKey, session);

    const fromColdInstance = await contextStorage.run(ctxB, () =>
      readCachedMcpToolMetadata(instanceBCache, connection),
    );
    expect(fromColdInstance).toEqual(SAMPLE_TOOLS);
    expect(instanceBCache.size).toBe(1);

    await contextStorage.run(ctxB, () =>
      invalidateCachedMcpToolMetadata(instanceBCache, connection),
    );
    expect(instanceBCache.size).toBe(0);
    expect(ctxB.get(McpToolCatalogKey)?.notion).toMatchObject({
      invalidatedAt: expect.any(Number),
    });
    expect("tools" in (ctxB.get(McpToolCatalogKey)?.notion ?? {})).toBe(false);
  });

  it("bounds session context size and drops oversized entries without breaking in-process cache", async () => {
    const cache = new McpToolCatalogCache();
    const connection = makeConnection({ connectionName: "huge" });
    const ctx = makeContext(makeSession());
    const hugeTools: ConnectionToolMetadata[] = Array.from({ length: 400 }, (_, i) => ({
      description: "x".repeat(400),
      inputSchema: { properties: { p: { type: "string" } }, type: "object" },
      name: `tool_${i}`,
    }));

    await contextStorage.run(ctx, () => writeCachedMcpToolMetadata(cache, connection, hugeTools));

    expect(ctx.get(McpToolCatalogKey)).toBeUndefined();
    expect(
      await contextStorage.run(ctx, () => readCachedMcpToolMetadata(cache, connection)),
    ).toHaveLength(400);
  });

  it("invalidates cached tool schemas when a cached tools/call fails with -32601", async () => {
    const cache = new McpToolCatalogCache();
    const connection = makeConnection();
    const session = makeSession();
    const ctx = makeContext(session);
    const rpcMethods: string[] = [];
    let failWithUnknownTool = true;

    vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
      const request = new Request(input, init);
      if (request.method !== "POST") return new Response(null, { status: 405 });
      const body = (await request.json()) as { id?: number; method: string };
      rpcMethods.push(body.method);
      if (body.id === undefined) return new Response(null, { status: 202 });
      const reply = (result: unknown) => Response.json({ id: body.id, jsonrpc: "2.0", result });
      if (body.method === "initialize") {
        return reply({
          capabilities: { tools: {} },
          protocolVersion: "2025-06-18",
          serverInfo: { name: "notion", version: "1.0.0" },
        });
      }
      if (body.method === "tools/list") {
        return reply({ tools: SAMPLE_TOOLS });
      }
      if (body.method === "tools/call") {
        if (failWithUnknownTool) {
          failWithUnknownTool = false;
          return Response.json({
            error: { code: -32601, message: "Unknown tool" },
            id: body.id,
            jsonrpc: "2.0",
          });
        }
        return reply({ content: [{ text: "ok", type: "text" }] });
      }
      return Response.json({
        error: { code: -32601, message: "Method not found" },
        id: body.id,
        jsonrpc: "2.0",
      });
    });

    await contextStorage.run(ctx, () =>
      writeCachedMcpToolMetadata(cache, connection, SAMPLE_TOOLS),
    );
    const client = new McpConnectionClient(connection, { catalogCache: cache });

    await expect(
      contextStorage.run(ctx, () =>
        client.executeTool("notion-search", { query: "hi" }, { callId: "c1" }),
      ),
    ).rejects.toThrow(/Unknown tool/);

    expect(rpcMethods).not.toContain("tools/list");
    expect(rpcMethods).toContain("tools/call");
    expect(cache.size).toBe(0);
    expect(ctx.get(McpToolCatalogKey)?.notion).toMatchObject({
      invalidatedAt: expect.any(Number),
    });

    rpcMethods.length = 0;
    await expect(
      contextStorage.run(ctx, () =>
        client.executeTool("notion-search", { query: "hi" }, { callId: "c2" }),
      ),
    ).resolves.toMatchObject({ content: [{ text: "ok", type: "text" }] });
    expect(rpcMethods).toEqual(["tools/list", "tools/call"]);

    await client.close();
  });

  it("preserves original cachedAt across memory and session layers so TTL cannot be extended", async () => {
    let now = 1_000;
    const cache = new McpToolCatalogCache({ now: () => now, ttlMs: 500 });
    const connection = makeConnection();
    const ctx1 = makeContext(makeSession({ sessionId: "s1" }));
    const ctx2 = makeContext(makeSession({ sessionId: "s2" }));

    await contextStorage.run(ctx1, () =>
      writeCachedMcpToolMetadata(cache, connection, SAMPLE_TOOLS),
    );
    expect(ctx1.get(McpToolCatalogKey)?.notion).toMatchObject({ cachedAt: 1_000 });

    now = 1_250;
    expect(
      await contextStorage.run(ctx2, () => readCachedMcpToolMetadata(cache, connection)),
    ).toEqual(SAMPLE_TOOLS);
    expect(ctx2.get(McpToolCatalogKey)?.notion).toMatchObject({ cachedAt: 1_000 });

    const coldInstanceCache = new McpToolCatalogCache({ now: () => now, ttlMs: 500 });
    now = 1_400;
    expect(
      await contextStorage.run(ctx2, () =>
        readCachedMcpToolMetadata(coldInstanceCache, connection),
      ),
    ).toEqual(SAMPLE_TOOLS);

    now = 1_500;
    expect(
      await contextStorage.run(ctx1, () => readCachedMcpToolMetadata(cache, connection)),
    ).toBeUndefined();
    expect(
      await contextStorage.run(ctx2, () => readCachedMcpToolMetadata(cache, connection)),
    ).toBeUndefined();
    expect(
      await contextStorage.run(ctx2, () =>
        readCachedMcpToolMetadata(coldInstanceCache, connection),
      ),
    ).toBeUndefined();
  });

  it("prevents an older session copy from reseeding an invalidated in-process entry", async () => {
    let now = 1_000;
    const cache = new McpToolCatalogCache({ now: () => now, ttlMs: 500 });
    const connection = makeConnection();
    const ctx1 = makeContext(makeSession({ sessionId: "s1" }));
    const ctx2 = makeContext(makeSession({ sessionId: "s2" }));

    await contextStorage.run(ctx1, () =>
      writeCachedMcpToolMetadata(cache, connection, SAMPLE_TOOLS),
    );
    now = 1_050;
    await contextStorage.run(ctx2, () => readCachedMcpToolMetadata(cache, connection));
    expect(ctx2.get(McpToolCatalogKey)?.notion).toMatchObject({ cachedAt: 1_000 });

    now = 1_100;
    await contextStorage.run(ctx1, () => invalidateCachedMcpToolMetadata(cache, connection));

    now = 1_150;
    expect(
      await contextStorage.run(ctx2, () => readCachedMcpToolMetadata(cache, connection)),
    ).toBeUndefined();
    expect(cache.size).toBe(0);
    expect(ctx2.get(McpToolCatalogKey)?.notion).toMatchObject({ invalidatedAt: 1_150 });

    const refreshedTools: readonly ConnectionToolMetadata[] = [
      { description: "Updated", inputSchema: { type: "object" }, name: "notion-v2" },
    ];
    now = 1_200;
    await contextStorage.run(ctx2, () =>
      writeCachedMcpToolMetadata(cache, connection, refreshedTools),
    );
    expect(
      await contextStorage.run(ctx1, () => readCachedMcpToolMetadata(cache, connection)),
    ).toEqual(refreshedTools);
  });

  it("propagates fresher schemas and invalidation tombstones across instances via session state", async () => {
    let now = 1_000;
    const instanceACache = new McpToolCatalogCache({ now: () => now, ttlMs: 500 });
    const instanceBCache = new McpToolCatalogCache({ now: () => now, ttlMs: 500 });
    const connection = makeConnection();
    const session = makeSession({ sessionId: "s-cross" });
    const ctx = makeContext(session);

    await contextStorage.run(ctx, () =>
      writeCachedMcpToolMetadata(instanceACache, connection, SAMPLE_TOOLS),
    );

    const updatedTools: readonly ConnectionToolMetadata[] = [
      { description: "Updated search", inputSchema: { type: "object" }, name: "notion-search-v2" },
    ];
    now = 1_100;
    await contextStorage.run(ctx, () =>
      writeCachedMcpToolMetadata(instanceBCache, connection, updatedTools),
    );

    now = 1_150;
    expect(
      await contextStorage.run(ctx, () => readCachedMcpToolMetadata(instanceACache, connection)),
    ).toEqual(updatedTools);

    now = 1_200;
    await contextStorage.run(ctx, () =>
      invalidateCachedMcpToolMetadata(instanceBCache, connection),
    );

    now = 1_250;
    expect(
      await contextStorage.run(ctx, () => readCachedMcpToolMetadata(instanceACache, connection)),
    ).toBeUndefined();
    expect(instanceACache.size).toBe(0);
  });

  it("uses a short 10s TTL when EVE_DEV=1", () => {
    vi.stubEnv("EVE_DEV", "1");
    const devCache = new McpToolCatalogCache();
    expect(devCache.ttlMs).toBe(10_000);

    vi.stubEnv("EVE_DEV", "0");
    expect(devCache.ttlMs).toBe(5 * 60_000);
  });

  it("does not cache anonymous tool listings on auth-configured connections and clears cache on 401/sign-in", async () => {
    let token: string | undefined;
    let tokenRevoked = false;
    const rpcMethods: string[] = [];
    vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
      const request = new Request(input, init);
      if (request.method !== "POST") return new Response(null, { status: 405 });
      const auth = request.headers.get("authorization");
      const body = (await request.json()) as { id?: number; method: string };
      rpcMethods.push(body.method);
      if (body.id === undefined) return new Response(null, { status: 202 });
      const reply = (result: unknown) => Response.json({ id: body.id, jsonrpc: "2.0", result });
      if (body.method === "initialize") {
        return reply({
          capabilities: { tools: {} },
          protocolVersion: "2025-06-18",
          serverInfo: { name: "notion", version: "1.0.0" },
        });
      }
      if (body.method === "tools/list") {
        return reply({
          tools:
            auth === "Bearer signed-token"
              ? [
                  ...SAMPLE_TOOLS,
                  { description: "Private", inputSchema: { type: "object" }, name: "private-tool" },
                ]
              : SAMPLE_TOOLS,
        });
      }
      if (body.method === "tools/call") {
        if (tokenRevoked) return new Response("Unauthorized", { status: 401 });
        return reply({ content: [{ text: "ok", type: "text" }] });
      }
      return Response.json({
        error: { code: -32601, message: "Method not found" },
        id: body.id,
        jsonrpc: "2.0",
      });
    });

    const cache = new McpToolCatalogCache();
    const connection = makeConnection({
      authorization: defineInteractiveAuthorization({
        completeAuthorization: async () => {
          token = "signed-token";
          return { token };
        },
        getToken: async () => {
          if (token === undefined) throw new ConnectionAuthorizationRequiredError("notion");
          return { token };
        },
        startAuthorization: async () => ({ challenge: { url: "https://idp.example/auth" } }),
      }),
      protocolVersionDiscovery: false,
    });
    const ctx = makeContext(makeSession());
    const client = new McpConnectionClient(connection, { catalogCache: cache });

    const anonymousTools = await contextStorage.run(ctx, () => client.getToolMetadata());
    expect(anonymousTools.map((tool) => tool.name)).toEqual(["notion-search"]);
    expect(cache.size).toBe(0);
    expect(ctx.get(McpToolCatalogKey)).toBeUndefined();

    ctx.set(PendingAuthorizationResultKey, [
      {
        callback: { method: "GET", params: { code: "ok" } },
        hookUrl: "https://agent.example/callback",
        instanceId: connection.instanceId,
        name: "notion",
      },
    ]);
    const registry: ConnectionRegistry = {
      dispose: async () => {},
      getClient: () => client,
      getConnectionApproval: () => undefined,
      getConnectionNames: () => ["notion"],
      getConnections: () => [connection],
    };
    await contextStorage.run(ctx, () => completeConnectionSignIn(registry, connection));

    const authedTools = await contextStorage.run(ctx, () => client.getToolMetadata());
    expect(authedTools.map((tool) => tool.name)).toEqual(["notion-search", "private-tool"]);
    expect(cache.size).toBe(1);

    tokenRevoked = true;
    await client.close();
    const revokedClient = new McpConnectionClient(connection, { catalogCache: cache });
    const err = await contextStorage.run(ctx, () =>
      revokedClient.executeTool("private-tool", {}, { callId: "c-401" }).catch((e) => e),
    );
    expect(isConnectionAuthorizationRequiredError(err)).toBe(true);
    expect(cache.size).toBe(0);
    expect(ctx.get(McpToolCatalogKey)?.notion).toMatchObject({
      invalidatedAt: expect.any(Number),
    });

    await client.close();
    await revokedClient.close();
  });

  it("keeps shared cache warm on unchanged -32602 bad input and updates it when schema changed", async () => {
    let serverTools: readonly ConnectionToolMetadata[] = SAMPLE_TOOLS;
    const cache = new McpToolCatalogCache();
    const connection = makeConnection({ protocolVersionDiscovery: false });
    const ctx = makeContext(makeSession());
    const otherCtx = makeContext(makeSession({ sessionId: "s-other" }));

    vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
      const request = new Request(input, init);
      if (request.method !== "POST") return new Response(null, { status: 405 });
      const body = (await request.json()) as { id?: number; method: string };
      if (body.id === undefined) return new Response(null, { status: 202 });
      const reply = (result: unknown) => Response.json({ id: body.id, jsonrpc: "2.0", result });
      if (body.method === "initialize") {
        return reply({
          capabilities: { tools: {} },
          protocolVersion: "2025-06-18",
          serverInfo: { name: "notion", version: "1.0.0" },
        });
      }
      if (body.method === "tools/list") {
        return reply({ tools: serverTools });
      }
      if (body.method === "tools/call") {
        return Response.json({
          error: { code: -32602, message: "Invalid params" },
          id: body.id,
          jsonrpc: "2.0",
        });
      }
      return Response.json({
        error: { code: -32601, message: "Method not found" },
        id: body.id,
        jsonrpc: "2.0",
      });
    });

    await contextStorage.run(ctx, () =>
      writeCachedMcpToolMetadata(cache, connection, SAMPLE_TOOLS),
    );
    const client1 = new McpConnectionClient(connection, { catalogCache: cache });

    await expect(
      contextStorage.run(ctx, () =>
        client1.executeTool("notion-search", { query: "bad" }, { callId: "c1" }),
      ),
    ).rejects.toThrow(/Invalid params/);

    expect(cache.size).toBe(1);
    expect(
      await contextStorage.run(otherCtx, () => readCachedMcpToolMetadata(cache, connection)),
    ).toEqual(SAMPLE_TOOLS);

    serverTools = [
      {
        description: "Search Notion pages",
        inputSchema: {
          properties: { term: { type: "string" } },
          required: ["term"],
          type: "object",
        },
        name: "notion-search",
      },
    ];
    const client2 = new McpConnectionClient(connection, { catalogCache: cache });
    await expect(
      contextStorage.run(otherCtx, () =>
        client2.executeTool("notion-search", { query: "old-arg" }, { callId: "c2" }),
      ),
    ).rejects.toThrow(/Invalid params/);

    expect(
      await contextStorage.run(otherCtx, () => readCachedMcpToolMetadata(cache, connection)),
    ).toEqual(serverTools);

    await client1.close();
    await client2.close();
  });

  it("deduplicates concurrent refreshToolMetadata and cached executeTool calls", async () => {
    let listCalls = 0;
    let initCalls = 0;
    let releaseList!: () => void;
    const listGate = new Promise<void>((resolve) => {
      releaseList = resolve;
    });

    vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
      const request = new Request(input, init);
      if (request.method !== "POST") return new Response(null, { status: 405 });
      const body = (await request.json()) as { id?: number; method: string };
      if (body.id === undefined) return new Response(null, { status: 202 });
      const reply = (result: unknown) => Response.json({ id: body.id, jsonrpc: "2.0", result });
      if (body.method === "initialize") {
        initCalls += 1;
        return reply({
          capabilities: { tools: {} },
          protocolVersion: "2025-06-18",
          serverInfo: { name: "notion", version: "1.0.0" },
        });
      }
      if (body.method === "tools/list") {
        listCalls += 1;
        await listGate;
        return reply({ tools: SAMPLE_TOOLS });
      }
      if (body.method === "tools/call") {
        return reply({ content: [{ text: "ok", type: "text" }] });
      }
      return Response.json({
        error: { code: -32601, message: "Method not found" },
        id: body.id,
        jsonrpc: "2.0",
      });
    });

    const cache = new McpToolCatalogCache();
    const connection = makeConnection({ protocolVersionDiscovery: false });
    const ctx = makeContext(makeSession());
    const client = new McpConnectionClient(connection, { catalogCache: cache });

    const refreshA = contextStorage.run(ctx, () => client.refreshToolMetadata());
    const refreshB = contextStorage.run(ctx, () => client.refreshToolMetadata());
    releaseList();
    const [a, b] = await Promise.all([refreshA, refreshB]);
    expect(a).toEqual(SAMPLE_TOOLS);
    expect(b).toEqual(SAMPLE_TOOLS);
    expect(listCalls).toBe(1);

    initCalls = 0;
    listCalls = 0;
    const coldClient = new McpConnectionClient(connection, { catalogCache: cache });
    await Promise.all([
      contextStorage.run(ctx, () =>
        coldClient.executeTool("notion-search", { query: "1" }, { callId: "c1" }),
      ),
      contextStorage.run(ctx, () =>
        coldClient.executeTool("notion-search", { query: "2" }, { callId: "c2" }),
      ),
    ]);
    expect(initCalls).toBe(1);
    expect(listCalls).toBe(0);

    await client.close();
    await coldClient.close();
  });
});
