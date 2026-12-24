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
  it("keeps sessionful listings and tool calls usable with per-request headers", async () => {
    const ctx = new ContextContainer();
    ctx.set(SessionKey, {
      auth: { current: null, initiator: null },
      sessionId: "shared",
      turn: { id: "one", sequence: 1 },
    });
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
    const ctx = new ContextContainer();
    ctx.set(SessionKey, {
      auth: { current: null, initiator: null },
      sessionId: "test",
      turn: { id: "turn", sequence: 1 },
    });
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
    async (challenge) => {
      const publicRequest = gate();
      const { client, requests, call, read } = server(async (request) => {
        if (request.method === "tools/call" && request.params?.name === "public") {
          await publicRequest.wait();
          return undefined;
        }
        if (request.method === "skills/get" || request.params?.name === "private") {
          if (challenge === "tool challenge") {
            return reply(request, {
              _meta: { "mcp/www_authenticate": "Bearer" },
              content: [],
              isError: true,
            });
          }
          return new Response(null, { status: 401 });
        }
        return undefined;
      });
      await client.getToolMetadata();
      const publicResult = settle(call());
      await publicRequest.entered;
      const denied = challenge === "skill 401" ? read() : call("private");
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
