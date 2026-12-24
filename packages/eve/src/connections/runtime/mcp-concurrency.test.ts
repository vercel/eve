import { afterEach, describe, expect, it, vi } from "vitest";

import { ConnectionAuthorizationRequiredError } from "#connections/errors.js";
import { McpConnectionClient } from "#connections/runtime/mcp-client.js";
import { ContextContainer, contextStorage } from "#context/container.js";
import { SessionKey } from "#context/keys.js";

type RpcRequest = {
  readonly id?: number;
  readonly method: string;
  readonly params?: { readonly name?: string };
};
type Incoming = RpcRequest & { readonly session: string | null; readonly headers: Headers };

const tools = ["public", "private"].map((name) => ({
  name,
  inputSchema: { type: "object" },
}));
const content = { content: [{ type: "text", text: "completed" }], isError: false };
const clients: McpConnectionClient[] = [];

function server(
  respond: (request: Incoming) => Promise<Response | undefined>,
  options: {
    readonly sessionful?: boolean;
    readonly authorization?: {
      principalType: "app";
      getToken(): Promise<{ token: string; expiresAt?: number }>;
      evict(): void;
    };
    readonly headers?: Record<string, () => string>;
  } = {},
) {
  const requests: Incoming[] = [];
  let initializes = 0;
  vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
    const request = new Request(input, init);
    if (request.method !== "POST") return new Response(null, { status: 405 });
    const rpc = (await request.json()) as RpcRequest;
    const incoming = {
      ...rpc,
      session: request.headers.get("mcp-session-id"),
      headers: request.headers,
    };
    requests.push(incoming);
    if (rpc.method === "initialize") {
      initializes += 1;
      return Response.json(
        {
          jsonrpc: "2.0",
          id: rpc.id,
          result: {
            capabilities: {
              tools: {},
              resources: {},
              extensions: { "io.modelcontextprotocol/skills": {} },
            },
            protocolVersion: "2025-06-18",
            serverInfo: { name: "concurrency", version: "1" },
          },
        },
        { headers: options.sessionful ? { "mcp-session-id": String(initializes) } : {} },
      );
    }
    if (rpc.id === undefined) return new Response(null, { status: 202 });
    const custom = await respond(incoming);
    if (custom !== undefined) return custom;
    if (rpc.method === "tools/list") return reply(rpc, { tools });
    if (rpc.method === "skills/list") return reply(rpc, { skills: [] });
    if (rpc.method === "tools/call") return reply(rpc, content);
    throw new Error(`Unexpected MCP request: ${rpc.method}`);
  });
  const client = new McpConnectionClient({
    connectionName: "knowledge",
    description: "MCP concurrency fixture",
    logicalPath: "connections/knowledge.ts",
    sourceId: "connections/knowledge",
    sourceKind: "module",
    headers: options.headers,
    authorization: options.authorization,
    protocol: "mcp",
    protocolVersionDiscovery: false,
    skills: true,
    url: "https://mcp.example.test",
  });
  clients.push(client);
  const call = (name = "public", callId = name) => client.executeTool(name, {}, { callId });
  const read = () => client.readSkill("guide", undefined, new AbortController().signal);
  const list = (method: string) =>
    method === "tools/list" ? client.getToolMetadata() : client.listSkills();
  return { client, requests, initializes: () => initializes, call, read, list };
}

function reply(request: RpcRequest, result: unknown): Response {
  return Response.json({ jsonrpc: "2.0", id: request.id, result });
}

function sessionContext() {
  const ctx = new ContextContainer();
  ctx.set(SessionKey, {
    auth: { current: null, initiator: null },
    sessionId: "shared",
    turn: { id: "one", sequence: 1 },
  });
  return ctx;
}

function challenge(request: Incoming) {
  return reply(request, {
    _meta: { "mcp/www_authenticate": "Bearer" },
    content: [],
    isError: true,
  });
}

function gate() {
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  return {
    entered: entered.promise,
    release: release.resolve,
    async wait() {
      entered.resolve();
      await release.promise;
    },
  };
}

function settle(promise: Promise<unknown>) {
  return promise.then(
    (value) => ({ value }),
    (error: unknown) => ({ error }),
  );
}

afterEach(async () => {
  await Promise.all(clients.splice(0).map(async (client) => await client.close()));
  vi.unstubAllGlobals();
});

describe("MCP concurrent requests", () => {
  it("reuses session state after a bearer expires, including parallel calls with the new token", async () => {
    let token = "expired";
    const { client, call, requests, initializes } = server(async () => undefined, {
      sessionful: true,
      authorization: {
        principalType: "app",
        getToken: async () => ({ token, expiresAt: token === "expired" ? 0 : Date.now() + 60000 }),
        evict: vi.fn(),
      },
    });
    await contextStorage.run(new ContextContainer(), async () => {
      await client.getToolMetadata();
      token = "fresh";
      await Promise.all([call("public", "one"), call("public", "two")]);
      await call("public", "three");
    });
    const calls = requests.filter((request) => request.method === "tools/call");
    expect(calls.map((request) => request.headers.get("authorization"))).toEqual(
      Array(3).fill("Bearer fresh"),
    );
    expect(calls.map((request) => request.session)).toEqual(["2", "2", "2"]);
    expect(initializes()).toBe(2);
  });

  it("reuses the replacement session after refreshing a 401 during a tool call", async () => {
    let token = "old";
    const { client, call, requests } = server(
      async (request) => {
        if (
          request.method === "tools/call" &&
          request.headers.get("authorization") === "Bearer old"
        )
          return new Response(null, { status: 401 });
        return undefined;
      },
      {
        sessionful: true,
        authorization: {
          principalType: "app",
          getToken: async () => ({ token }),
          evict: () => {
            token = "new";
          },
        },
      },
    );
    await contextStorage.run(new ContextContainer(), async () => {
      await client.getToolMetadata();
      await call("private");
      await call("public");
    });
    expect(requests.filter((r) => r.method === "tools/call").map((r) => r.session)).toEqual([
      "1",
      "2",
      "2",
    ]);
  });

  it("requests sign-in when the server rejects both the initial and refreshed bearer", async () => {
    const tokens: (string | null)[] = [];
    let next = 0;
    const { call, initializes } = server(
      async (request) => {
        if (request.method !== "tools/call") return undefined;
        tokens.push(request.headers.get("authorization"));
        return new Response(null, { status: 401 });
      },
      {
        sessionful: true,
        authorization: {
          principalType: "app",
          getToken: async () => ({ token: String(++next) }),
          evict: vi.fn(),
        },
      },
    );
    await contextStorage.run(new ContextContainer(), async () => {
      await expect(call("private")).rejects.toBeInstanceOf(ConnectionAuthorizationRequiredError);
    });
    expect(tokens).toEqual(["Bearer 1", "Bearer 2"]);
    expect(initializes()).toBe(2);
  });

  it("evicts a challenged bearer after a per-request header changes the session", async () => {
    const evict = vi.fn();
    const ctx = sessionContext();
    let next = 0;
    const { client, call, requests } = server(
      async (request) => (request.method === "tools/call" ? challenge(request) : undefined),
      {
        sessionful: true,
        headers: { "x-request-id": () => String(++next) },
        authorization: {
          principalType: "app",
          getToken: async () => ({ token: "rejected" }),
          evict,
        },
      },
    );
    await contextStorage.run(ctx, async () => {
      await expect(call()).rejects.toBeInstanceOf(ConnectionAuthorizationRequiredError);
      expect(evict).toHaveBeenCalledOnce();
      await client.getToolMetadata();
    });
    expect(requests.filter((r) => r.method === "tools/list")).toHaveLength(2);
  });

  it.each([true, false])(
    "only evicts a late challenged bearer if still cached (same: %s)",
    async (same) => {
      const ctx = sessionContext();
      const blocked = gate();
      const evict = vi.fn();
      let id = "a";
      const { client, call } = server(
        async (request) => {
          if (request.params?.name !== "private") return undefined;
          await blocked.wait();
          return challenge(request);
        },
        {
          sessionful: true,
          headers: { "x-request-id": () => id },
          authorization: {
            principalType: "app",
            getToken: async () => ({
              token: same ? "stable" : id,
              expiresAt: !same && id === "a" ? 0 : Date.now() + 60_000,
            }),
            evict,
          },
        },
      );
      await contextStorage.run(ctx, async () => {
        await client.getToolMetadata();
        const late = settle(call("private"));
        await blocked.entered;
        id = "b";
        await call("public");
        blocked.release();
        await expect(late).resolves.toHaveProperty(
          "error",
          expect.any(ConnectionAuthorizationRequiredError),
        );
        expect(evict).toHaveBeenCalledTimes(same ? 1 : 0);
      });
    },
  );

  it("serves a scoped skill cache hit without replacing another scope's live tool session", async () => {
    let tenant = "tools";
    const { client, call, requests, initializes } = server(
      async (request) =>
        request.method === "skills/list"
          ? reply(request, { skills: [], ttlMs: 60_000 })
          : undefined,
      { sessionful: true, headers: { "X-Tenant": () => tenant } },
    );
    await contextStorage.run(sessionContext(), async () => {
      await client.getToolMetadata();
      tenant = "manuals";
      await client.listSkills();
      tenant = "tools";
      await call();
      const before = requests.length;
      tenant = "manuals";
      await expect(client.listSkills()).resolves.toEqual([]);
      expect(requests).toHaveLength(before);
      tenant = "tools";
      await call();
    });
    expect(initializes()).toBe(3);
    expect(requests.filter((r) => r.method === "tools/call").map((r) => r.session)).toEqual([
      "3",
      "3",
    ]);
  });

  it("keeps sessionful listings and tool calls usable with per-request headers", async () => {
    const ctx = sessionContext();
    let next = 0;
    const { client, call, requests } = server(async () => undefined, {
      sessionful: true,
      headers: { "X-Request-Id": () => String(++next) },
    });
    await contextStorage.run(ctx, async () => {
      await client.connect();
      const [listed, skills] = await Promise.all([client.getToolMetadata(), client.listSkills()]);
      expect(listed.map((t) => t.name)).toEqual(["public", "private"]);
      expect(skills).toEqual([]);
      await Promise.all(Array.from({ length: 6 }, (_, index) => call("public", String(index))));
    });
    expect(requests.filter((r) => r.method === "tools/call")).toHaveLength(6);
    const sessions = requests.filter((r) => r.method === "initialize");
    for (const request of requests) {
      if (!request.session) continue;
      expect(request.headers.get("x-request-id")).toBe(
        sessions[Number(request.session) - 1]?.headers.get("x-request-id"),
      );
    }
  });
  it.each(["tools/list", "skills/list"])(
    "preserves a public %s while the other listing requires sign-in",
    async (publicMethod) => {
      const publicRequest = gate();
      const { client, initializes, list } = server(async (request) => {
        if (request.method !== publicMethod) return new Response(null, { status: 401 });
        await publicRequest.wait();
        return undefined;
      });
      const publicResult = settle(list(publicMethod));
      await publicRequest.entered;
      const privateMethod = publicMethod === "tools/list" ? "skills/list" : "tools/list";
      await expect(list(privateMethod)).rejects.toBeInstanceOf(
        ConnectionAuthorizationRequiredError,
      );
      publicRequest.release();
      await expect(publicResult).resolves.toEqual({
        value:
          publicMethod === "tools/list" ? tools.map((tool) => ({ ...tool, description: "" })) : [],
      });
      expect(client.reusable).toBe(true);
      await client.connect();
      expect(initializes()).toBe(2);
    },
  );

  it("does not reuse a pending anonymous catalog after a challenge and sign-in", async () => {
    const ctx = sessionContext();
    await contextStorage.run(ctx, async () => {
      const anonymousRequest = gate();
      let token = "anonymous";
      const { client, initializes } = server(
        async (request) => {
          if (request.method === "skills/list") return new Response(null, { status: 401 });
          if (request.method === "tools/list") {
            const name =
              request.headers.get("authorization") === "anonymous" ? "public" : "signed-in";
            if (name === "public") await anonymousRequest.wait();
            return reply(request, { tools: [{ name, inputSchema: { type: "object" } }] });
          }
          return undefined;
        },
        { headers: { Authorization: () => token } },
      );
      const anonymous = settle(client.getToolMetadata());
      await anonymousRequest.entered;
      await expect(client.listSkills()).rejects.toBeInstanceOf(
        ConnectionAuthorizationRequiredError,
      );
      token = "signed-in";
      const signedIn = await client.getToolMetadata();
      expect(signedIn.map((tool) => tool.name)).toEqual(["signed-in"]);
      anonymousRequest.release();
      await expect(anonymous).resolves.toHaveProperty("value");
      await expect(client.getToolMetadata()).resolves.toEqual(signedIn);
      expect(initializes()).toBe(2);
    });
  });

  it.each(["skill 401", "tool 401", "tool challenge"])(
    "does not cancel an in-flight tool call on a %s",
    async (kind) => {
      const publicRequest = gate();
      const { client, requests, call, read } = server(async (request) => {
        if (request.method === "tools/call" && request.params?.name === "public") {
          await publicRequest.wait();
          return undefined;
        }
        if (request.method === "skills/get" || request.params?.name === "private") {
          if (kind === "tool challenge") return challenge(request);
          return new Response(null, { status: 401 });
        }
        return undefined;
      });
      await client.getToolMetadata();
      const publicResult = settle(call());
      await publicRequest.entered;
      const denied = kind === "skill 401" ? read() : call("private");
      await expect(denied).rejects.toBeInstanceOf(ConnectionAuthorizationRequiredError);
      publicRequest.release();
      await expect(publicResult).resolves.toEqual({ value: content });
      expect(requests.filter((request) => request.params?.name === "public")).toHaveLength(1);
      expect(client.reusable).toBe(true);
    },
  );

  it("does not retire a replacement transport when an old request returns a late 401", async () => {
    const skillRequest = gate();
    const toolRequest = gate();
    const { client, initializes, call, read } = server(async (request) => {
      if (request.method === "skills/get") {
        await skillRequest.wait();
        return new Response(null, { status: 401 });
      }
      if (request.params?.name === "private") return new Response(null, { status: 401 });
      if (request.method === "tools/call") await toolRequest.wait();
      return undefined;
    });
    await client.getToolMetadata();
    const deniedSkill = settle(read());
    await skillRequest.entered;
    await expect(call("private")).rejects.toBeInstanceOf(ConnectionAuthorizationRequiredError);
    const publicCall = settle(call());
    await toolRequest.entered;
    skillRequest.release();
    await expect(deniedSkill).resolves.toHaveProperty(
      "error",
      expect.any(ConnectionAuthorizationRequiredError),
    );
    toolRequest.release();
    await expect(publicCall).resolves.toEqual({ value: content });
    expect(initializes()).toBe(2);
    expect(client.reusable).toBe(true);
  });

  it.each(["tools/list", "skills/list"])(
    "shares one reconnect when %s expires before a late 404 from the other listing",
    async (firstMethod) => {
      const entered = Promise.withResolvers<void>();
      const expireFirst = Promise.withResolvers<void>();
      const expireLate = Promise.withResolvers<void>();
      const replacement = gate();
      let oldRequests = 0;
      const { client, initializes, requests } = server(
        async (request) => {
          if (request.session === "1") {
            oldRequests += 1;
            if (oldRequests === 2) entered.resolve();
            await (request.method === firstMethod ? expireFirst.promise : expireLate.promise);
            return new Response(null, { status: 404 });
          }
          if (request.session === "2" && request.method === firstMethod) await replacement.wait();
          return undefined;
        },
        { sessionful: true },
      );
      await client.connect();
      const toolResult = settle(client.getToolMetadata());
      const skillResult = settle(client.listSkills());
      await entered.promise;
      expireFirst.resolve();
      await replacement.entered;
      expireLate.resolve();
      await expect(
        firstMethod === "tools/list" ? skillResult : toolResult,
      ).resolves.not.toHaveProperty("error");
      replacement.release();
      await expect(toolResult).resolves.toHaveProperty("value");
      await expect(skillResult).resolves.toEqual({ value: [] });
      expect(initializes()).toBe(2);
      expect(requests.filter((request) => request.method === "tools/list")).toHaveLength(2);
      expect(requests.filter((request) => request.method === "skills/list")).toHaveLength(2);
      expect(client.reusable).toBe(true);
    },
  );

  it.each([200, 500])(
    "does not cancel or replay a concurrent mutation returning HTTP %s when a listing expires",
    async (status) => {
      const mutationRequest = gate();
      const { client, initializes, requests, call } = server(
        async (request) => {
          if (request.method === "tools/call") {
            await mutationRequest.wait();
            return status === 200 ? reply(request, content) : new Response(null, { status });
          }
          if (request.method === "skills/list" && request.session === "1") {
            return new Response(null, { status: 404 });
          }
          return undefined;
        },
        { sessionful: true },
      );
      await client.getToolMetadata();
      const mutation = settle(call("public", "mutation"));
      await mutationRequest.entered;
      await expect(client.listSkills()).resolves.toEqual([]);
      mutationRequest.release();
      if (status === 200) await expect(mutation).resolves.toEqual({ value: content });
      else await expect(mutation).resolves.toHaveProperty("error.statusCode", 500);
      expect(requests.filter((request) => request.method === "tools/call")).toHaveLength(1);
      expect(initializes()).toBe(2);
    },
  );

  it("does not multiply tool-call expiry retries through catalog reloads", async () => {
    const { initializes, requests, call } = server(
      async (request) => {
        if (
          request.method === "tools/call" ||
          (request.method === "tools/list" && request.session !== "1")
        ) {
          return new Response(null, { status: 404 });
        }
        return undefined;
      },
      { sessionful: true },
    );
    await expect(call("public", "mutation")).rejects.toThrow(/404/u);
    expect(initializes()).toBe(2);
    expect(requests.filter((request) => request.method === "tools/call")).toHaveLength(2);
  });

  it("bounds expiry retries to one and does not retry a sessionless 404", async () => {
    const { client, initializes, requests } = server(
      async () => new Response(null, { status: 404 }),
      {
        sessionful: true,
      },
    );
    await expect(client.listSkills()).rejects.toThrow(/404/u);
    expect(initializes()).toBe(2);
    expect(requests.filter((request) => request.method === "skills/list")).toHaveLength(2);
    expect(client.reusable).toBe(false);

    const sessionless = server(async () => new Response(null, { status: 404 }));
    await expect(sessionless.client.listSkills()).rejects.toThrow(/404/u);
    expect(sessionless.initializes()).toBe(1);
  });
});
