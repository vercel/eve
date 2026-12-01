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
import { ConnectionAuthorizationFailedError } from "#connections/errors.js";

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

    const changedStaticHeader = makeConnection({
      headers: { "X-Api-Key": "other-secret-456" },
    });
    expect(
      await contextStorage.run(ctx, () => readCachedMcpToolMetadata(cache, changedStaticHeader)),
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
    expect(ctxB.get(McpToolCatalogKey)).toBeUndefined();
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

  it("invalidates cached tool schemas when a cached tools/call fails with -32601 or -32602", async () => {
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
    expect(ctx.get(McpToolCatalogKey)).toBeUndefined();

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
    expect(ctx1.get(McpToolCatalogKey)?.notion?.cachedAt).toBe(1_000);

    now = 1_250;
    expect(
      await contextStorage.run(ctx2, () => readCachedMcpToolMetadata(cache, connection)),
    ).toEqual(SAMPLE_TOOLS);
    expect(ctx2.get(McpToolCatalogKey)?.notion?.cachedAt).toBe(1_000);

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
    expect(ctx2.get(McpToolCatalogKey)?.notion?.cachedAt).toBe(1_000);

    now = 1_100;
    await contextStorage.run(ctx1, () => invalidateCachedMcpToolMetadata(cache, connection));

    now = 1_150;
    expect(
      await contextStorage.run(ctx2, () => readCachedMcpToolMetadata(cache, connection)),
    ).toBeUndefined();
    expect(cache.size).toBe(0);
    expect(ctx2.get(McpToolCatalogKey)).toBeUndefined();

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
});
