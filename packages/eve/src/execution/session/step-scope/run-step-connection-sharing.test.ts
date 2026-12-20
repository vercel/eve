import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ContextContainer } from "#context/container.js";
import { ConnectionRegistryKey, LiveCacheScopeKey } from "#context/keys.js";
import { SessionKey, type Session } from "#context/keys.js";
import { withContextScope } from "#execution/session/step-scope/run-step.js";
import { deserializeContext, serializeContext } from "#execution/session/serialize-context.js";
import type { HarnessSessionBase } from "#harness/types.js";
import { createStatefulMcpServer, type StatefulMcpServer } from "#testing/stateful-mcp-server.js";
import { defineMcpClientConnection } from "#definitions/authoring/connections/mcp.js";
import { sessionAgentFromConfig } from "#hosts/runtime/session-agent-from-config.js";
import { mcpClientPool } from "#connections/runtime/mcp-client-pool.js";
import {
  McpToolCatalogKey,
  mcpToolCatalogCache,
} from "#connections/runtime/mcp-tool-catalog-cache.js";
import { ConnectionRegistryImpl } from "#connections/runtime/registry.js";
import { SessionAgentKey } from "#execution/session/runtime-context-keys.js";
import type { ResolvedConnectionDefinition } from "#compiler/types.js";

const testSession = vi.hoisted(() => ({ current: undefined as Session | undefined }));

vi.mock("#execution/session/step-scope/providers/session.js", async () => {
  const { SessionKey: key } = await import("#context/keys.js");
  return {
    sessionProvider: {
      create: () =>
        testSession.current === undefined ? undefined : { value: testSession.current },
      key,
    },
  };
});
vi.mock("#execution/session/step-scope/providers/sandbox.js", () => ({
  sandboxProvider: { create: () => undefined, key: { name: "test.sandbox" } },
}));
vi.mock("#connections/runtime/mcp-client-pool.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("#connections/runtime/mcp-client-pool.js")>();
  return { ...actual, mcpClientPool: new actual.McpClientPool({ idleMs: 20 }) };
});

const connection: ResolvedConnectionDefinition = {
  connectionName: "fixture",
  description: "stateful MCP fixture",
  logicalPath: "agent/connections/fixture.ts",
  protocol: "mcp",
  sourceId: "connections/fixture",
  sourceKind: "module",
  url: "http://127.0.0.1:8000/mcp",
};

const agent = sessionAgentFromConfig({
  connections: {
    fixture: defineMcpClientConnection({
      description: connection.description,
      url: connection.url,
    }),
  },
  id: "test-agent",
  model: "openai/gpt-5.4",
  name: "test-agent",
});

function session(turn: number, principalId = "user-1", sessionId = "session-1"): Session {
  const auth = {
    attributes: {},
    authenticator: "test",
    principalId,
    principalType: "user",
  };
  return {
    auth: { current: auth, initiator: auth },
    sessionId,
    turn: { id: `turn_${turn}`, sequence: turn },
  };
}

async function step(current: Session): Promise<void> {
  testSession.current = current;
  const ctx = new ContextContainer();
  ctx.set(SessionAgentKey, agent);
  await withContextScope(ctx, {} as HarnessSessionBase, async (harnessSession) => {
    expect(ctx.get(SessionKey)).toBe(current);
    const client = ctx.require(ConnectionRegistryKey).getClient("fixture");
    await client.getToolMetadata();
    await client.executeTool("ping", {}, { callId: "call-1" });
    return { result: undefined, session: harnessSession };
  });
}

describe("MCP clients shared across the steps of a turn", () => {
  let server: StatefulMcpServer;
  let rpcMethods: string[];
  let observedHeaders: { readonly method: string; readonly headers: Headers }[];

  const sessions = () =>
    new Set(server.requests.map((request) => request.sessionId).filter((id) => id !== null));
  const initializes = () =>
    server.requests.filter(
      (request) =>
        request.method === "POST" && request.sessionId === null && request.status === 200,
    );

  beforeEach(() => {
    server = createStatefulMcpServer();
    rpcMethods = [];
    observedHeaders = [];
    vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
      const request = new Request(input, init);
      if (request.method === "POST") {
        const body = (await request
          .clone()
          .json()
          .catch(() => undefined)) as { readonly method?: string } | undefined;
        if (typeof body?.method === "string") {
          rpcMethods.push(body.method);
          observedHeaders.push({ headers: new Headers(request.headers), method: body.method });
        }
      }
      return await server.fetch(request);
    });
  });

  afterEach(async () => {
    testSession.current = undefined;
    await mcpClientPool.closeIdle();
    mcpToolCatalogCache.clear();
    vi.unstubAllGlobals();
  });

  it("reuses one MCP session and tool listing for every step of a turn", async () => {
    await step(session(1));
    const afterFirstStep = server.requests.length;
    await step(session(1));
    await step(session(1));

    expect(initializes()).toHaveLength(1);
    expect(sessions().size).toBe(1);
    expect(server.requests.length - afterFirstStep).toBe(2);

    await server.waitForRequest((request) => request.method === "DELETE");
    expect(server.liveSessions.size).toBe(0);
    expect(mcpClientPool.size).toBe(0);
  });

  it("reconnects when the server forgot the session between steps", async () => {
    await step(session(1));
    const [expired] = sessions();
    await server.fetch(connection.url, {
      headers: { "mcp-session-id": expired! },
      method: "DELETE",
    });
    expect(server.liveSessions.size).toBe(0);

    await step(session(1));

    expect(initializes()).toHaveLength(2);
  });

  it("reuses one MCP session across turns for the same session and caller, and isolates other callers or sessions", async () => {
    await step(session(1));
    await step(session(2));
    await step(session(2, "user-2"));
    await step(session(1, "user-1", "session-2"));

    expect(initializes()).toHaveLength(3);
    expect(sessions().size).toBe(3);
  });

  it("keeps a separate client per step when there is no session", async () => {
    await step(undefined as never);
    await step(undefined as never);

    expect(initializes()).toHaveLength(2);
    expect(server.requests.filter((request) => request.method === "DELETE")).toHaveLength(2);
  });

  const runInScope = async (
    current: Session,
    fn: (registry: ConnectionRegistryImpl) => Promise<void>,
    ctx = new ContextContainer(),
  ) => {
    testSession.current = current;
    ctx.set(SessionAgentKey, agent);
    await withContextScope(ctx, {} as HarnessSessionBase, async (harnessSession) => {
      await fn(ctx.require(ConnectionRegistryKey) as ConnectionRegistryImpl);
      return { result: undefined, session: harnessSession };
    });
    return ctx;
  };

  it("reuses the warm MCP session on a new turn and skips tools/list on a new session", async () => {
    await step(session(1));
    expect(rpcMethods.filter((method) => method === "tools/list")).toHaveLength(1);

    rpcMethods.length = 0;
    await runInScope(session(2), async (registry) => {
      const client = registry.getClient("fixture");
      const tools = await client.getToolMetadata();
      expect(tools.map((tool) => tool.name)).toEqual(["ping"]);
      await client.executeTool("ping", {}, { callId: "call-2" });
    });
    expect(rpcMethods).toEqual(["tools/call"]);

    rpcMethods.length = 0;
    await runInScope(session(1, "user-1", "session-2"), async (registry) => {
      const client = registry.getClient("fixture");
      await client.getToolMetadata();
      await client.executeTool("ping", {}, { callId: "call-3" });
    });
    expect(rpcMethods).not.toContain("tools/list");
    expect(rpcMethods).toContain("initialize");
    expect(rpcMethods).toContain("tools/call");
  });

  it("skips tools/list on a cold instance using durable session context schemas", async () => {
    const current = session(1);
    const step1Ctx = await runInScope(current, async (registry) => {
      const tools = await registry.getClient("fixture").getToolMetadata();
      expect(tools.map((tool) => tool.name)).toEqual(["ping"]);
    });

    step1Ctx.delete(SessionAgentKey);
    const serialized = serializeContext(step1Ctx);
    expect(serialized[McpToolCatalogKey.name]).toBeDefined();

    await mcpClientPool.closeIdle();
    mcpToolCatalogCache.clear();
    rpcMethods.length = 0;

    const step2Ctx = await deserializeContext(serialized);
    await runInScope(
      current,
      async (registry) => {
        const client = registry.getClient("fixture");
        const tools = await client.getToolMetadata();
        expect(tools.map((tool) => tool.name)).toEqual(["ping"]);
        const result = await client.executeTool("ping", {}, { callId: "call-cold" });
        expect(result).toMatchObject({ content: [{ text: "pong", type: "text" }] });
      },
      step2Ctx,
    );

    expect(rpcMethods).not.toContain("tools/list");
    expect(rpcMethods).toContain("initialize");
    expect(rpcMethods).toContain("tools/call");
  });

  it("pools dynamic MCP clients across steps with refreshed headers and reconnects when identity changes", async () => {
    let headerMap: Record<string, string> = { "x-initial-token": "step-1" };
    const runDynamicStep = (instanceId: string, callTool: boolean) =>
      runInScope(session(1), async (registry) => {
        const currentHeaders = headerMap;
        const dynamicConnection: ResolvedConnectionDefinition = {
          ...connection,
          connectionName: "dyn",
          headers: () => currentHeaders,
          instanceId,
        };
        await registry.replaceDynamicConnections(new Map([["resolver", [dynamicConnection]]]));
        const client = registry.getClient("dyn");
        const tools = await client.getToolMetadata();
        expect(tools.map((tool) => tool.name)).toEqual(["ping"]);
        if (callTool) await client.executeTool("ping", {}, { callId: "call-dyn" });
      });

    await runDynamicStep("connection:dyn-1", false);
    expect(rpcMethods).toContain("tools/list");

    rpcMethods.length = 0;
    observedHeaders.length = 0;
    headerMap = { "x-step-token": "step-2" };
    await runDynamicStep("connection:dyn-1", true);
    expect(rpcMethods).toEqual(["tools/call"]);
    expect(observedHeaders.at(-1)?.headers.get("x-step-token")).toBe("step-2");
    expect(observedHeaders.at(-1)?.headers.get("x-initial-token")).toBeNull();

    rpcMethods.length = 0;
    await runDynamicStep("connection:dyn-2", true);
    expect(rpcMethods).toContain("initialize");
    expect(rpcMethods).toContain("tools/call");

    rpcMethods.length = 0;
    const otherScopeCtx = new ContextContainer();
    otherScopeCtx.set(LiveCacheScopeKey, "other-runtime");
    await runInScope(
      session(1),
      async (registry) => {
        await registry.replaceDynamicConnections(
          new Map([
            [
              "resolver",
              [{ ...connection, connectionName: "dyn", instanceId: "connection:dyn-2" }],
            ],
          ]),
        );
        const client = registry.getClient("dyn");
        await client.getToolMetadata();
        await client.executeTool("ping", {}, { callId: "call-other-scope" });
      },
      otherScopeCtx,
    );
    expect(rpcMethods).toContain("initialize");
    expect(rpcMethods).toContain("tools/call");
  });
});
