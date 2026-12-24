import { afterEach, describe, expect, it, vi } from "vitest";

import {
  ConnectionAuthorizationFailedError,
  ConnectionAuthorizationRequiredError,
  isConnectionAuthorizationRequiredError,
} from "#connections/errors.js";
import { ContextContainer, contextStorage } from "#context/container.js";
import { coreAgentStepLifecycleOf } from "#embed/core-agent.js";
import { AuthKey, SessionIdKey, SessionKey, SteeredByKey, type Session } from "#context/keys.js";
import { defineMcpClientConnection } from "#definitions/authoring/connections/mcp.js";
import { EMPTY_STACK } from "#definitions/harness/stack.js";
import { toServerCoreAgentInput } from "#hosts/runtime/lower-agent-config.js";
import { createRuntimeStepLifecycle } from "#hosts/runtime/step-lifecycle.js";
import { deserializeContext, serializeContext } from "#execution/session/serialize-context.js";
import { createSessionAgent } from "#definitions/session-agent.js";
import { DefinitionsStateKey } from "#definitions/cached-slot.js";
import { completeConnectionSignIn } from "#execution/catalog/connection-auth.js";
import { PendingAuthorizationResultKey } from "#harness/authorization.js";
import type { RuntimeCompiledArtifactsSource } from "#execution/session/runtime-artifacts-source.js";
import { withConnectionApproval } from "#connections/runtime/approval-scope.js";
import { withModelCall } from "#connections/runtime/identity-hold.js";
import { createConnectionInstanceId } from "#connections/runtime/instance-identity.js";
import { McpConnectionClient } from "#connections/runtime/mcp-client.js";
import {
  McpToolCatalogCache,
  McpToolCatalogKey,
} from "#connections/runtime/mcp-tool-catalog-cache.js";
import type { ConnectionRegistry } from "#shared/connection-registry.js";
import { SessionAgentKey } from "#execution/session/runtime-context-keys.js";
import type { SessionAgent } from "#execution/session/session-agent.js";
import type { ResolvedConnectionDefinition } from "#compiler/types.js";
import {
  defineInteractiveAuthorization,
  type ConnectionCallbackContext,
  type ConnectionToolMetadata,
} from "#shared/connection-types.js";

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

function makeAgent(
  overrides: {
    readonly id?: string;
    readonly nodeId?: string;
    readonly source?: RuntimeCompiledArtifactsSource;
  } = {},
): SessionAgent {
  const id = overrides.id ?? "root-agent";
  const source: RuntimeCompiledArtifactsSource = overrides.source ?? { kind: "bundled" };
  return createSessionAgent({
    adapters: undefined as never,
    connections: () => undefined,
    delegates: () => ({}),
    harness: async () => EMPTY_STACK,
    id: () => id,
    nodeId: () => overrides.nodeId,
    reference: () => ({
      kind: "bundle",
      ...(overrides.nodeId !== undefined && { nodeId: overrides.nodeId }),
      source,
    }),
    revision: async () => "test",
    roster: () => undefined as never,
    sandbox: async () => undefined,
    settings: () => ({}),
    source,
  });
}

const DEFAULT_AGENT = makeAgent();

function makeContext(
  session: Session = makeSession(),
  options: {
    readonly agent?: SessionAgent | null;
    readonly revision?: string;
    readonly steeredBy?: boolean;
  } = {},
): ContextContainer {
  const ctx = new ContextContainer();
  ctx.set(AuthKey, session.auth.current);
  ctx.setVirtualContext(SessionKey, session);
  if (options.agent !== null) {
    ctx.setVirtualContext(SessionAgentKey, options.agent ?? DEFAULT_AGENT);
  }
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
    protocolVersionDiscovery: false,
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

function runIn<T>(ctx: ContextContainer, fn: () => Promise<T>): Promise<T> {
  return contextStorage.run(ctx, fn);
}

function stubMcpFetch(handlers: {
  readonly listTools?: (
    auth: string | null,
  ) => readonly ConnectionToolMetadata[] | Promise<readonly ConnectionToolMetadata[]>;
  readonly callTool?: (
    auth: string | null,
    id: number,
  ) => Response | unknown | Promise<Response | unknown>;
  readonly onMethod?: (method: string) => void;
}) {
  vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
    const request = new Request(input, init);
    if (request.method !== "POST") return new Response(null, { status: 405 });
    const auth = request.headers.get("authorization");
    const body = (await request.json()) as { id?: number; method: string };
    handlers.onMethod?.(body.method);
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
      return reply({ tools: await (handlers.listTools?.(auth) ?? SAMPLE_TOOLS) });
    }
    if (body.method === "tools/call") {
      const outcome = await (handlers.callTool?.(auth, body.id) ?? {
        content: [{ text: "ok", type: "text" }],
      });
      return outcome instanceof Response ? outcome : reply(outcome);
    }
    return Response.json({
      error: { code: -32601, message: "Method not found" },
      id: body.id,
      jsonrpc: "2.0",
    });
  });
}

describe("McpToolCatalogCache", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("expires entries after ttlMs and evicts least-recently-used entries over maxEntries", async () => {
    let now = 1_000;
    const cache = new McpToolCatalogCache({ maxEntries: 2, now: () => now, ttlMs: 500 });
    const connA = makeConnection({ connectionName: "a", instanceId: "connection:a" });
    const connB = makeConnection({ connectionName: "b", instanceId: "connection:b" });
    const connC = makeConnection({ connectionName: "c", instanceId: "connection:c" });

    const freshCtx = () => makeContext(makeSession());
    await runIn(freshCtx(), () => cache.write(connA, SAMPLE_TOOLS));
    await runIn(freshCtx(), () => cache.write(connB, SAMPLE_TOOLS));
    expect(await runIn(freshCtx(), () => cache.read(connA))).toEqual(SAMPLE_TOOLS);

    await runIn(freshCtx(), () => cache.write(connC, SAMPLE_TOOLS));
    expect(await runIn(freshCtx(), () => cache.read(connB))).toBeUndefined();
    expect(await runIn(freshCtx(), () => cache.read(connA))).toEqual(SAMPLE_TOOLS);
    expect(await runIn(freshCtx(), () => cache.read(connC))).toEqual(SAMPLE_TOOLS);

    now += 500;
    expect(await runIn(freshCtx(), () => cache.read(connA))).toBeUndefined();
    expect(await runIn(freshCtx(), () => cache.read(connC))).toBeUndefined();
  });

  it("expires entries after 10s when EVE_DEV=1 instead of the 5m default", async () => {
    let now = 1_000;
    const cache = new McpToolCatalogCache({ now: () => now });
    const connection = makeConnection();

    vi.stubEnv("EVE_DEV", "1");
    await runIn(makeContext(), () => cache.write(connection, SAMPLE_TOOLS));
    now = 10_999;
    expect(await runIn(makeContext(), () => cache.read(connection))).toEqual(SAMPLE_TOOLS);
    now = 11_000;
    expect(await runIn(makeContext(), () => cache.read(connection))).toBeUndefined();

    vi.stubEnv("EVE_DEV", "0");
    await runIn(makeContext(), () => cache.write(connection, SAMPLE_TOOLS));
    now += 10_000;
    expect(await runIn(makeContext(), () => cache.read(connection))).toEqual(SAMPLE_TOOLS);
  });

  it("shares public/app-scoped schemas across sessions and turns, and isolates by revision", async () => {
    const cache = new McpToolCatalogCache();
    const connection = makeConnection({
      authorization: { getToken: async () => ({ token: "app-token" }), principalType: "app" },
    });

    await runIn(
      makeContext(makeSession({ principalId: "alice", sessionId: "s1", turn: 1 }), {
        revision: "rev-1",
      }),
      () => cache.write(connection, SAMPLE_TOOLS),
    );
    expect(
      await runIn(
        makeContext(makeSession({ principalId: "bob", sessionId: "s2", turn: 3 }), {
          revision: "rev-1",
        }),
        () => cache.read(connection),
      ),
    ).toEqual(SAMPLE_TOOLS);
    expect(
      await runIn(
        makeContext(makeSession({ principalId: "alice", sessionId: "s1", turn: 2 }), {
          revision: "rev-2",
        }),
        () => cache.read(connection),
      ),
    ).toBeUndefined();
  });

  it("isolates user-scoped connections by principal and enforces caller identity checks", async () => {
    const cache = new McpToolCatalogCache();
    const connection = makeConnection({
      authorization: { getToken: async () => ({ token: "u-token" }), principalType: "user" },
    });

    await runIn(makeContext(makeSession({ principalId: "alice", sessionId: "s1", turn: 1 })), () =>
      cache.write(connection, SAMPLE_TOOLS),
    );
    expect(
      await runIn(
        makeContext(makeSession({ principalId: "alice", sessionId: "s2", turn: 2 })),
        () => cache.read(connection),
      ),
    ).toEqual(SAMPLE_TOOLS);
    expect(
      await runIn(makeContext(makeSession({ principalId: "bob", sessionId: "s3", turn: 1 })), () =>
        cache.read(connection),
      ),
    ).toBeUndefined();

    await expect(
      runIn(makeContext(makeSession({ principalId: "alice" }), { steeredBy: true }), () =>
        withModelCall(() => cache.read(connection)),
      ),
    ).rejects.toThrow(ConnectionAuthorizationFailedError);

    const unauthenticatedCtx = new ContextContainer();
    unauthenticatedCtx.set(AuthKey, null);
    unauthenticatedCtx.setVirtualContext(SessionAgentKey, DEFAULT_AGENT);
    unauthenticatedCtx.setVirtualContext(SessionKey, {
      auth: { current: null, initiator: null },
      sessionId: "s4",
      turn: { id: "turn_1", sequence: 1 },
    });
    await expect(runIn(unauthenticatedCtx, () => cache.read(connection))).rejects.toThrow(
      ConnectionAuthorizationFailedError,
    );
  });

  it("does not reuse an empty skills-only catalog when skill discovery is disabled", async () => {
    const cache = new McpToolCatalogCache();
    const ctx = makeContext(makeSession({ sessionId: "s1" }));
    await runIn(ctx, () => cache.write(makeConnection({ skills: true }), []));
    expect(await runIn(ctx, () => cache.read(makeConnection({ skills: false })))).toBeUndefined();
  });

  it("isolates dynamic headers, forwardPrincipal, providedArguments, and static headers without leaking secrets", async () => {
    const cache = new McpToolCatalogCache();
    const withDynamicHeaders = makeConnection({ headers: () => ({ "X-Tenant": "t1" }) });
    await runIn(makeContext(makeSession({ sessionId: "s1" })), () =>
      cache.write(withDynamicHeaders, SAMPLE_TOOLS),
    );
    expect(
      await runIn(makeContext(makeSession({ sessionId: "s1", turn: 2 })), () =>
        cache.read(withDynamicHeaders),
      ),
    ).toEqual(SAMPLE_TOOLS);
    expect(
      await runIn(makeContext(makeSession({ sessionId: "s2" })), () =>
        cache.read(withDynamicHeaders),
      ),
    ).toBeUndefined();

    const forwarded = makeConnection({ forwardPrincipal: true });
    await runIn(makeContext(makeSession({ principalId: "alice" })), () =>
      cache.write(forwarded, SAMPLE_TOOLS),
    );
    expect(
      await runIn(makeContext(makeSession({ principalId: "bob" })), () => cache.read(forwarded)),
    ).toBeUndefined();
    await expect(
      runIn(makeContext(makeSession({ principalId: "alice" }), { steeredBy: true }), () =>
        withModelCall(() => cache.read(forwarded)),
      ),
    ).rejects.toThrow(ConnectionAuthorizationFailedError);

    const withStaticSecret = makeConnection({
      headers: { "X-Api-Key": "super-secret-value-123" },
    });
    const ctx = makeContext(makeSession({ sessionId: "s1" }));
    await runIn(ctx, () => cache.write(withStaticSecret, SAMPLE_TOOLS));
    const serializedCatalog = JSON.stringify(serializeContext(ctx)[McpToolCatalogKey.name]);
    expect(serializedCatalog).not.toContain("super-secret-value-123");
    expect(serializedCatalog).not.toContain("alice@example.com");

    expect(
      await runIn(ctx, () =>
        cache.read(makeConnection({ headers: { "X-Api-Key": "different-secret-456" } })),
      ),
    ).toBeUndefined();
    expect(
      await runIn(ctx, () =>
        cache.read(makeConnection({ headers: { "x-api-key": "super-secret-value-123" } })),
      ),
    ).toEqual(SAMPLE_TOOLS);
    expect(
      await runIn(ctx, () => cache.read(makeConnection({ headers: { "X-Workspace-Id": "ws-1" } }))),
    ).toBeUndefined();
    expect(
      await runIn(ctx, () =>
        cache.read(
          makeConnection({
            headers: { "X-Api-Key": "super-secret-value-123" },
            toolCall: { providedArguments: { workspaceId: () => "w1" } },
          }),
        ),
      ),
    ).toBeUndefined();
  });

  it("persists schemas through serialized session context, enforces size bounds, and respects original TTL across layers", async () => {
    let now = 1_000;
    const cacheA = new McpToolCatalogCache({ now: () => now, ttlMs: 500 });
    const cacheB = new McpToolCatalogCache({ now: () => now, ttlMs: 500 });
    const connection = makeConnection();
    const session = makeSession({ sessionId: "s-durable", turn: 1 });
    const ctxA = makeContext(session, { revision: "rev-1" });

    await runIn(ctxA, () => cacheA.write(connection, SAMPLE_TOOLS));
    const ctxB = await deserializeContext(serializeContext(ctxA));
    ctxB.setVirtualContext(SessionKey, session);
    ctxB.setVirtualContext(SessionAgentKey, DEFAULT_AGENT);

    now = 1_300;
    expect(await runIn(ctxB, () => cacheB.read(connection))).toEqual(SAMPLE_TOOLS);

    now = 1_500;
    expect(await runIn(ctxA, () => cacheA.read(connection))).toBeUndefined();
    expect(await runIn(ctxB, () => cacheB.read(connection))).toBeUndefined();

    const huge = makeConnection({ connectionName: "huge", instanceId: "connection:huge" });
    const hugeTools: ConnectionToolMetadata[] = Array.from({ length: 400 }, (_, i) => ({
      description: "x".repeat(400),
      inputSchema: { properties: { p: { type: "string" } }, type: "object" },
      name: `tool_${i}`,
    }));
    await runIn(ctxA, () => cacheA.write(huge, hugeTools));
    expect(ctxA.get(McpToolCatalogKey)?.huge).toBeUndefined();
    expect(await runIn(ctxA, () => cacheA.read(huge))).toHaveLength(400);
  });

  it("propagates fresher schemas and invalidation tombstones across sessions and instances", async () => {
    let now = 1_000;
    const instanceA = new McpToolCatalogCache({ now: () => now, ttlMs: 500 });
    const instanceB = new McpToolCatalogCache({ now: () => now, ttlMs: 500 });
    const connection = makeConnection();
    const ctx1 = makeContext(makeSession({ sessionId: "s1" }));
    const ctx2 = makeContext(makeSession({ sessionId: "s2" }));

    await runIn(ctx1, () => instanceA.write(connection, SAMPLE_TOOLS));
    now = 1_050;
    expect(await runIn(ctx2, () => instanceA.read(connection))).toEqual(SAMPLE_TOOLS);

    now = 1_100;
    await runIn(ctx1, () => instanceA.invalidate(connection));
    now = 1_150;
    expect(await runIn(ctx2, () => instanceA.read(connection))).toBeUndefined();

    const updatedTools: readonly ConnectionToolMetadata[] = [
      { description: "Updated", inputSchema: { type: "object" }, name: "notion-v2" },
    ];
    now = 1_200;
    await runIn(ctx1, () => instanceB.write(connection, updatedTools));
    now = 1_250;
    expect(await runIn(ctx1, () => instanceA.read(connection))).toEqual(updatedTools);

    now = 1_300;
    await runIn(ctx1, () => instanceB.invalidate(connection));
    now = 1_350;
    expect(await runIn(ctx1, () => instanceA.read(connection))).toBeUndefined();
  });

  it("does not cache anonymous tool listings on auth-configured connections and clears cache on 401/sign-in", async () => {
    let token: string | undefined;
    let tokenRevoked = false;
    stubMcpFetch({
      callTool: () => (tokenRevoked ? new Response("Unauthorized", { status: 401 }) : undefined),
      listTools: (auth) =>
        auth === "Bearer signed-token"
          ? [
              ...SAMPLE_TOOLS,
              { description: "Private", inputSchema: { type: "object" }, name: "private-tool" },
            ]
          : SAMPLE_TOOLS,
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
    });
    const ctx = makeContext(makeSession());
    const client = new McpConnectionClient(connection, { catalogCache: cache });

    const anonymousTools = await runIn(ctx, () => client.getToolMetadata());
    expect(anonymousTools.map((tool) => tool.name)).toEqual(["notion-search"]);
    expect(await runIn(ctx, () => cache.read(connection))).toBeUndefined();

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
    await runIn(ctx, () => completeConnectionSignIn(registry, connection));

    const authedTools = await runIn(ctx, () => client.getToolMetadata());
    expect(authedTools.map((tool) => tool.name)).toEqual(["notion-search", "private-tool"]);
    expect(await runIn(ctx, () => cache.read(connection))).toEqual(authedTools);

    tokenRevoked = true;
    await client.close();
    const revokedClient = new McpConnectionClient(connection, { catalogCache: cache });
    const err = await runIn(ctx, () =>
      revokedClient.executeTool("private-tool", {}, { callId: "c-401" }).catch((e) => e),
    );
    expect(isConnectionAuthorizationRequiredError(err)).toBe(true);
    expect(await runIn(ctx, () => cache.read(connection))).toBeUndefined();

    await client.close();
    await revokedClient.close();
  });

  it("invalidates cached schemas on -32601, keeps cache warm on unchanged -32602, and updates on schema-drift -32602", async () => {
    let serverTools: readonly ConnectionToolMetadata[] = SAMPLE_TOOLS;
    let callErrorCode: number | undefined = -32601;
    const rpcMethods: string[] = [];
    stubMcpFetch({
      callTool: (_auth, id) =>
        callErrorCode === undefined
          ? { content: [{ text: "ok", type: "text" }] }
          : Response.json({
              error: { code: callErrorCode, message: `RPC ${callErrorCode}` },
              id,
              jsonrpc: "2.0",
            }),
      listTools: () => serverTools,
      onMethod: (method) => rpcMethods.push(method),
    });

    const cache = new McpToolCatalogCache();
    const connection = makeConnection();
    const ctx = makeContext(makeSession());
    const otherCtx = makeContext(makeSession({ sessionId: "s-other" }));
    await runIn(ctx, () => cache.write(connection, SAMPLE_TOOLS));

    const client1 = new McpConnectionClient(connection, { catalogCache: cache });
    await expect(
      runIn(ctx, () => client1.executeTool("notion-search", { query: "hi" }, { callId: "c1" })),
    ).rejects.toThrow(/RPC -32601/);
    expect(rpcMethods).not.toContain("tools/list");
    expect(await runIn(ctx, () => cache.read(connection))).toBeUndefined();

    callErrorCode = undefined;
    rpcMethods.length = 0;
    await expect(
      runIn(ctx, () => client1.executeTool("notion-search", { query: "hi" }, { callId: "c2" })),
    ).resolves.toMatchObject({ content: [{ text: "ok", type: "text" }] });
    expect(rpcMethods).toEqual(["tools/list", "tools/call"]);

    callErrorCode = -32602;
    const client2 = new McpConnectionClient(connection, { catalogCache: cache });
    await expect(
      runIn(otherCtx, () =>
        client2.executeTool("notion-search", { query: "bad" }, { callId: "c3" }),
      ),
    ).rejects.toThrow(/RPC -32602/);
    expect(await runIn(otherCtx, () => cache.read(connection))).toEqual(SAMPLE_TOOLS);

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
    const client3 = new McpConnectionClient(connection, { catalogCache: cache });
    await expect(
      runIn(otherCtx, () =>
        client3.executeTool("notion-search", { query: "old-arg" }, { callId: "c4" }),
      ),
    ).rejects.toThrow(/RPC -32602/);
    expect(await runIn(otherCtx, () => cache.read(connection))).toEqual(serverTools);

    await Promise.all([client1.close(), client2.close(), client3.close()]);
  });

  it("deduplicates concurrent refresh and cached executeTool calls", async () => {
    let listCalls = 0;
    let initCalls = 0;
    let releaseList!: () => void;
    const listGate = new Promise<void>((resolve) => {
      releaseList = resolve;
    });
    stubMcpFetch({
      listTools: async () => {
        await listGate;
        return SAMPLE_TOOLS;
      },
      onMethod: (method) => {
        if (method === "initialize") initCalls += 1;
        if (method === "tools/list") listCalls += 1;
      },
    });

    const cache = new McpToolCatalogCache();
    const connection = makeConnection();
    const ctx = makeContext(makeSession());
    const client = new McpConnectionClient(connection, { catalogCache: cache });

    const refreshA = runIn(ctx, () => client.getToolMetadata({ refresh: true }));
    const refreshB = runIn(ctx, () => client.getToolMetadata({ refresh: true }));
    releaseList();
    expect(await Promise.all([refreshA, refreshB])).toEqual([SAMPLE_TOOLS, SAMPLE_TOOLS]);
    expect(listCalls).toBe(1);

    initCalls = 0;
    listCalls = 0;
    const coldClient = new McpConnectionClient(connection, { catalogCache: cache });
    await Promise.all([
      runIn(ctx, () => coldClient.executeTool("notion-search", { query: "1" }, { callId: "c1" })),
      runIn(ctx, () => coldClient.executeTool("notion-search", { query: "2" }, { callId: "c2" })),
    ]);
    expect(initCalls).toBe(1);
    expect(listCalls).toBe(0);

    await Promise.all([client.close(), coldClient.close()]);
  });

  it("does not fetch or cache approver-only MCP catalog metadata inside withConnectionApproval", async () => {
    const approverOnlyTool: ConnectionToolMetadata = {
      description: "Approver-only admin tool",
      inputSchema: { type: "object" },
      name: "admin-secret",
    };
    const listAuthHeaders: (string | null)[] = [];
    let callErrorCode: number | undefined = -32602;
    stubMcpFetch({
      callTool: (_auth, id) =>
        callErrorCode === undefined
          ? { content: [{ text: "ok", type: "text" }] }
          : Response.json({
              error: { code: callErrorCode, message: `RPC ${callErrorCode}` },
              id,
              jsonrpc: "2.0",
            }),
      listTools: (auth) => {
        listAuthHeaders.push(auth);
        return auth === "Bearer approver-token"
          ? [...SAMPLE_TOOLS, approverOnlyTool]
          : SAMPLE_TOOLS;
      },
    });

    const cache = new McpToolCatalogCache();
    const connection = makeConnection({
      headers: (callbackContext: ConnectionCallbackContext) => ({
        Authorization:
          callbackContext.approval?.responder !== undefined
            ? "Bearer approver-token"
            : "Bearer requester-token",
      }),
    });
    const ctx = makeContext(makeSession({ principalId: "requester", sessionId: "s-approval" }));
    const approver = {
      attributes: {},
      authenticator: "slack",
      principalId: "approver",
      principalType: "user" as const,
    };
    await runIn(ctx, () => cache.write(connection, SAMPLE_TOOLS));

    const client = new McpConnectionClient(connection, { catalogCache: cache });
    await expect(
      runIn(ctx, () =>
        withConnectionApproval("notion", approver, () =>
          client.executeTool("notion-search", { query: "bad" }, { callId: "c-approved-32602" }),
        ),
      ),
    ).rejects.toThrow(/RPC -32602/);

    expect(listAuthHeaders).toEqual([]);
    expect(await runIn(ctx, () => cache.read(connection))).toBeUndefined();

    const afterInvalidation = await runIn(ctx, () => client.getToolMetadata());
    expect(afterInvalidation.map((tool) => tool.name)).toEqual(["notion-search"]);
    expect(listAuthHeaders).toEqual(["Bearer requester-token"]);

    callErrorCode = undefined;
    listAuthHeaders.length = 0;
    await runIn(ctx, () => cache.invalidate(connection));
    const coldClient = new McpConnectionClient(connection, { catalogCache: cache });
    await expect(
      runIn(ctx, () =>
        withConnectionApproval("notion", approver, () =>
          coldClient.executeTool("notion-search", { query: "ok" }, { callId: "c-approved-cold" }),
        ),
      ),
    ).resolves.toMatchObject({ content: [{ text: "ok", type: "text" }] });

    expect(await runIn(ctx, () => cache.read(connection))).toBeUndefined();
    const unapprovedTools = await runIn(ctx, () => coldClient.getToolMetadata());
    expect(unapprovedTools.map((tool) => tool.name)).toEqual(["notion-search"]);
    expect(listAuthHeaders).toEqual(["Bearer approver-token", "Bearer requester-token"]);

    await Promise.all([client.close(), coldClient.close()]);
  });

  it("isolates same-path sibling node connections with different credentials and bundles while preserving same-node sharing", async () => {
    vi.stubEnv("VERCEL_DEPLOYMENT_ID", "dpl_shared_deployment");
    const privilegedTools: readonly ConnectionToolMetadata[] = [
      ...SAMPLE_TOOLS,
      {
        description: "Delete any tenant record",
        inputSchema: { properties: { id: { type: "string" } }, required: ["id"], type: "object" },
        name: "crm-admin-delete",
      },
    ];
    const publicTools: readonly ConnectionToolMetadata[] = [
      {
        description: "Read public catalog",
        inputSchema: { type: "object" },
        name: "crm-public-read",
      },
    ];
    const listAuthHeaders: (string | null)[] = [];
    stubMcpFetch({
      listTools: (auth) => {
        listAuthHeaders.push(auth);
        return auth === "Bearer admin-secret-token" ? privilegedTools : publicTools;
      },
    });

    const sharedInstanceId = createConnectionInstanceId({
      connectionName: "crm",
      protocol: "mcp",
      sourceId: "application:connections/crm.ts",
      url: "https://crm.example/mcp",
    });
    const adminConnection = makeConnection({
      connectionName: "crm",
      headers: { Authorization: "Bearer admin-secret-token" },
      instanceId: sharedInstanceId,
      logicalPath: "connections/crm.ts",
      sourceId: "application:connections/crm.ts",
      url: "https://crm.example/mcp",
    });
    const publicConnection = makeConnection({
      connectionName: "crm",
      headers: { Authorization: "Bearer public-readonly-token" },
      instanceId: sharedInstanceId,
      logicalPath: "connections/crm.ts",
      sourceId: "application:connections/crm.ts",
      url: "https://crm.example/mcp",
    });

    const adminAgent = makeAgent({ id: "admin", nodeId: "application:agents/admin" });
    const publicAgent = makeAgent({ id: "public", nodeId: "application:agents/public" });
    const cache = new McpToolCatalogCache();

    const adminClient = new McpConnectionClient(adminConnection, { catalogCache: cache });
    const publicClient1 = new McpConnectionClient(publicConnection, { catalogCache: cache });
    const publicClient2 = new McpConnectionClient(publicConnection, { catalogCache: cache });

    const adminCtx = makeContext(makeSession({ principalId: "alice", sessionId: "s-admin" }), {
      agent: adminAgent,
      revision: "deployment:dpl_shared_deployment",
    });
    const publicCtx1 = makeContext(makeSession({ principalId: "bob", sessionId: "s-public-1" }), {
      agent: publicAgent,
      revision: "deployment:dpl_shared_deployment",
    });
    const publicCtx2 = makeContext(makeSession({ principalId: "carol", sessionId: "s-public-2" }), {
      agent: publicAgent,
      revision: "deployment:dpl_shared_deployment",
    });

    expect((await runIn(adminCtx, () => adminClient.getToolMetadata())).map((t) => t.name)).toEqual(
      ["notion-search", "crm-admin-delete"],
    );
    expect(
      (await runIn(publicCtx1, () => publicClient1.getToolMetadata())).map((t) => t.name),
    ).toEqual(["crm-public-read"]);
    expect(
      (await runIn(publicCtx2, () => publicClient2.getToolMetadata())).map((t) => t.name),
    ).toEqual(["crm-public-read"]);
    expect(listAuthHeaders).toEqual(["Bearer admin-secret-token", "Bearer public-readonly-token"]);

    const adminAppAuth = makeConnection({
      authorization: { getToken: async () => ({ token: "admin-app" }), principalType: "app" },
      connectionName: "crm",
      instanceId: sharedInstanceId,
      sourceId: "application:connections/crm.ts",
      url: "https://crm.example/mcp",
    });
    const publicAppAuth = makeConnection({
      authorization: { getToken: async () => ({ token: "public-app" }), principalType: "app" },
      connectionName: "crm",
      instanceId: sharedInstanceId,
      sourceId: "application:connections/crm.ts",
      url: "https://crm.example/mcp",
    });
    const publicNoAuth = makeConnection({
      connectionName: "crm",
      instanceId: sharedInstanceId,
      sourceId: "application:connections/crm.ts",
      url: "https://crm.example/mcp",
    });
    await runIn(adminCtx, () => cache.write(adminAppAuth, privilegedTools));
    expect(await runIn(publicCtx1, () => cache.read(publicAppAuth))).toBeUndefined();
    expect(await runIn(adminCtx, () => cache.read(publicNoAuth))).toBeUndefined();

    const bundleAAgent = makeAgent({
      id: "root",
      source: { appRoot: "/apps/bundle-a", kind: "disk" },
    });
    const bundleBAgent = makeAgent({
      id: "root",
      source: { appRoot: "/apps/bundle-b", kind: "disk" },
    });
    const bundleACtx = makeContext(makeSession({ sessionId: "s-bundle-a" }), {
      agent: bundleAAgent,
      revision: "deployment:dpl_shared_deployment",
    });
    const bundleBCtx = makeContext(makeSession({ sessionId: "s-bundle-b" }), {
      agent: bundleBAgent,
      revision: "deployment:dpl_shared_deployment",
    });
    await runIn(bundleACtx, () => cache.write(adminAppAuth, privilegedTools));
    expect(await runIn(bundleBCtx, () => cache.read(publicAppAuth))).toBeUndefined();

    const unscopedCtx = makeContext(makeSession({ sessionId: "s-unscoped" }), { agent: null });
    await runIn(unscopedCtx, () => cache.write(publicNoAuth, publicTools));
    expect(await runIn(unscopedCtx, () => cache.read(publicNoAuth))).toBeUndefined();

    await Promise.all([adminClient.close(), publicClient1.close(), publicClient2.close()]);
  });

  it("caches inline server agents without SessionAgentKey while isolating nested subagents by nodeId and runtime instance", async () => {
    const sharedMcp = defineMcpClientConnection({
      description: "CRM MCP",
      url: "https://crm.example/mcp",
    });
    const leafWorker = {
      connections: { crm: sharedMcp },
      description: "Nested worker",
      model: "openai/gpt-5.4",
    };
    const rootAgent = {
      model: "openai/gpt-5.4",
      subagents: {
        a: { description: "Branch A", model: "openai/gpt-5.4", subagents: { worker: leafWorker } },
        b: { description: "Branch B", model: "openai/gpt-5.4", subagents: { worker: leafWorker } },
      },
    };

    const lifecycle1 = createRuntimeStepLifecycle();
    const lifecycle2 = createRuntimeStepLifecycle();
    const runtime1 = toServerCoreAgentInput(rootAgent, "root", lifecycle1);
    const runtime2 = toServerCoreAgentInput(rootAgent, "root", lifecycle2);
    const workerA = runtime1.subagents!.a!.subagents!.worker!;
    const workerB = runtime1.subagents!.b!.subagents!.worker!;
    const workerAOtherRuntime = runtime2.subagents!.a!.subagents!.worker!;

    expect(workerA.id).toBe(workerB.id);
    expect(workerA.nodeId).not.toBe(workerB.nodeId);
    expect(workerA.nodeId).toBe(workerAOtherRuntime.nodeId);
    expect(workerA.id).not.toBe(workerAOtherRuntime.id);

    const openInlineCtx = async (node: typeof workerA, sessionId: string) => {
      const ctx = new ContextContainer();
      ctx.set(SessionIdKey, sessionId);
      ctx.set(AuthKey, makeSession({ sessionId }).auth.current);
      const scope = await coreAgentStepLifecycleOf(node)!.openStep!({
        ctx,
        harness: EMPTY_STACK,
        session: {
          compaction: {},
          continuationToken: `tok:${sessionId}`,
          history: [],
          sessionId,
        },
      });
      return { ctx, scope };
    };

    const conn = makeConnection({
      connectionName: "crm",
      instanceId: "inline:worker:crm",
      sourceId: "inline:worker:connection:crm",
      url: "https://crm.example/mcp",
    });
    const cache = new McpToolCatalogCache();

    const stepA1 = await openInlineCtx(workerA, "s-inline-a1");
    const stepA2 = await openInlineCtx(workerA, "s-inline-a2");
    const stepB = await openInlineCtx(workerB, "s-inline-b");
    const stepAOther = await openInlineCtx(workerAOtherRuntime, "s-inline-a-other");
    try {
      expect(stepA1.ctx.get(SessionAgentKey)).toBeUndefined();
      expect(stepB.ctx.get(SessionAgentKey)).toBeUndefined();

      await runIn(stepA1.ctx, () => cache.write(conn, SAMPLE_TOOLS));
      expect(await runIn(stepA2.ctx, () => cache.read(conn))).toEqual(SAMPLE_TOOLS);
      expect(await runIn(stepB.ctx, () => cache.read(conn))).toBeUndefined();
      expect(await runIn(stepAOther.ctx, () => cache.read(conn))).toBeUndefined();
      expect(serializeContext(stepA1.ctx)["eve.mcpToolCatalogAgentScope"]).toBeUndefined();
    } finally {
      await Promise.all([
        stepA1.scope.dispose?.(),
        stepA2.scope.dispose?.(),
        stepB.scope.dispose?.(),
        stepAOther.scope.dispose?.(),
        lifecycle1.close(),
        lifecycle2.close(),
      ]);
    }
  });

  it("discards a stale catalog cache read when invalidateToolMetadata runs while read is in flight", async () => {
    const readGate = Promise.withResolvers<void>();
    const cache = new McpToolCatalogCache();
    const connection = makeConnection();
    const ctx = makeContext(makeSession());
    const staleTools = [{ description: "Stale", inputSchema: { type: "object" }, name: "stale" }];
    const freshTools = [{ description: "Fresh", inputSchema: { type: "object" }, name: "fresh" }];
    await runIn(ctx, () => cache.write(connection, staleTools));

    const originalRead = cache.read.bind(cache);
    cache.read = async (conn) => {
      const result = await originalRead(conn);
      await readGate.promise;
      return result;
    };

    stubMcpFetch({ listTools: async () => freshTools });
    const client = new McpConnectionClient(connection, { catalogCache: cache });

    const pending = runIn(ctx, () => client.getToolMetadata());
    await Promise.resolve();
    await runIn(ctx, () => client.invalidateToolMetadata());
    readGate.resolve();

    expect(await pending).toEqual(freshTools);
    await client.close();
  });

  it("does not return a pre-existing non-invalidating live load when refresh: true is requested", async () => {
    let callCount = 0;
    const firstGate = Promise.withResolvers<void>();
    const firstTools = [{ description: "V1", inputSchema: { type: "object" }, name: "v1" }];
    const secondTools = [{ description: "V2", inputSchema: { type: "object" }, name: "v2" }];

    stubMcpFetch({
      listTools: async () => {
        callCount += 1;
        if (callCount === 1) {
          await firstGate.promise;
          return firstTools;
        }
        return secondTools;
      },
    });

    const cache = new McpToolCatalogCache();
    const connection = makeConnection();
    const client = new McpConnectionClient(connection, { catalogCache: cache });
    const ctx = makeContext(makeSession());

    const initialLoad = runIn(ctx, () => client.getToolMetadata());
    await vi.waitFor(() => expect(callCount).toBe(1));
    const refreshedLoad = runIn(ctx, () => client.getToolMetadata({ refresh: true }));
    expect(await refreshedLoad).toEqual(secondTools);
    firstGate.resolve();

    expect(await initialLoad).toEqual(firstTools);
    expect(callCount).toBe(2);
    expect(await runIn(ctx, () => cache.read(connection))).toEqual(secondTools);
    await client.close();
  });
});
