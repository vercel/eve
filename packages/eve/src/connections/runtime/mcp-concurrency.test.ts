import { afterEach, describe, expect, it, vi } from "vitest";

import type { ResolvedConnectionDefinition } from "#compiler/types.js";
import { ConnectionAuthorizationRequiredError } from "#connections/errors.js";
import { McpConnectionClient } from "#connections/runtime/mcp-client.js";
import { ContextContainer, contextStorage } from "#context/container.js";
import { SessionKey } from "#context/keys.js";

type Incoming = {
  readonly id?: number;
  readonly method: string;
  readonly params?: { readonly name?: string };
  readonly session: string | null;
  readonly headers: Headers;
};
type Respond = (request: Incoming) => Promise<Response | undefined> | Response | undefined;

const tools = ["public", "private"].map((name) => ({ name, inputSchema: { type: "object" } }));
const content = { content: [{ type: "text", text: "completed" }], isError: false };
const clients: McpConnectionClient[] = [];

function server(
  respond: Respond = () => undefined,
  {
    sessionful = true,
    ...connection
  }: Partial<ResolvedConnectionDefinition> & { readonly sessionful?: boolean } = {},
) {
  const requests: Incoming[] = [];
  vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
    const request = new Request(input, init);
    if (request.method !== "POST") return new Response(null, { status: 405 });
    const rpc = (await request.json()) as Omit<Incoming, "session" | "headers">;
    const incoming = {
      ...rpc,
      session: request.headers.get("mcp-session-id"),
      headers: request.headers,
    };
    requests.push(incoming);
    if (rpc.method === "initialize") {
      const session = String(requests.filter((r) => r.method === "initialize").length);
      return Response.json(
        {
          jsonrpc: "2.0",
          id: rpc.id,
          result: {
            capabilities: {
              tools: {},
              ...(connection.skills && {
                resources: {},
                extensions: { "io.modelcontextprotocol/skills": {} },
              }),
            },
            protocolVersion: "2025-06-18",
            serverInfo: { name: "concurrency", version: "1" },
          },
        },
        { headers: sessionful ? { "mcp-session-id": session } : {} },
      );
    }
    if (rpc.id === undefined) return new Response(null, { status: 202 });
    const custom = await respond(incoming);
    if (custom !== undefined) return custom;
    if (rpc.method === "tools/list") return reply(incoming, { tools });
    if (rpc.method === "skills/list") return reply(incoming, { skills: [] });
    if (rpc.method === "tools/call") return reply(incoming, content);
    throw new Error(`Unexpected MCP request: ${rpc.method}`);
  });
  const client = new McpConnectionClient({
    connectionName: "knowledge",
    description: "MCP concurrency fixture",
    logicalPath: "connections/knowledge.ts",
    protocol: "mcp",
    protocolVersionDiscovery: false,
    sourceId: "connections/knowledge",
    sourceKind: "module",
    url: "https://mcp.example.test",
    ...connection,
  });
  clients.push(client);
  return {
    client,
    requests,
    call: (name = "public", callId = name) => client.executeTool(name, {}, { callId }),
    sent: (method: string) => requests.filter((request) => request.method === method),
  };
}

function reply(request: Incoming, result: unknown): Response {
  return Response.json({ jsonrpc: "2.0", id: request.id, result });
}

function challenge(request: Incoming): Response {
  return reply(request, {
    _meta: { "mcp/www_authenticate": "Bearer" },
    content: [],
    isError: true,
  });
}

function status(code: number): Response {
  return new Response(null, { status: code });
}

function app(
  getToken: () => Promise<{ token: string; expiresAt?: number }>,
  evict: () => void = vi.fn(),
) {
  return { principalType: "app" as const, getToken, evict };
}

function inSession<T>(run: () => Promise<T>): Promise<T> {
  const ctx = new ContextContainer();
  ctx.set(SessionKey, {
    auth: { current: null, initiator: null },
    sessionId: "shared",
    turn: { id: "one", sequence: 1 },
  });
  return contextStorage.run(ctx, run);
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

const signInRequired = { error: expect.any(ConnectionAuthorizationRequiredError) };

afterEach(async () => {
  await Promise.all(clients.splice(0).map(async (client) => await client.close()));
  vi.unstubAllGlobals();
});

describe("MCP session lifecycle under concurrency", () => {
  it.each(["tools/list", "skills/list"])(
    "preserves a public %s when the other catalog needs sign-in",
    async (publicMethod) => {
      const pending = gate();
      const { client } = server(
        async (request) => {
          if (request.method !== publicMethod) return status(401);
          await pending.wait();
        },
        { skills: true, credentialBoundSessions: true },
      );
      const list = (method: string) =>
        method === "tools/list" ? client.getToolMetadata() : client.listSkills();
      const visible = settle(list(publicMethod));
      await pending.entered;
      await expect(
        settle(list(publicMethod === "tools/list" ? "skills/list" : "tools/list")),
      ).resolves.toEqual(signInRequired);
      pending.release();
      await expect(visible).resolves.toHaveProperty("value");
      expect(client.reusable).toBe(true);
    },
  );

  it.each(["tools/list", "skills/list"])(
    "shares a reconnect when %s expires before the other listing",
    async (first) => {
      const late = gate();
      const { client, sent } = server(
        async (request) => {
          if (request.session !== "1") return;
          if (request.method !== first) await late.wait();
          else await late.entered;
          return status(404);
        },
        { skills: true, credentialBoundSessions: true },
      );
      const tools = client.getToolMetadata();
      const skills = client.listSkills();
      await (first === "tools/list" ? tools : skills);
      late.release();
      await Promise.all([tools, skills]);
      expect(sent("initialize")).toHaveLength(2);
      expect(sent("skills/list").map((r) => r.session)).toEqual(["1", "2"]);
      expect(sent("tools/list").map((r) => r.session)).toEqual(["1", "2"]);
    },
  );

  it("keeps listings and parallel tool calls on the session their per-request headers opened", async () => {
    let next = 0;
    const { client, call, sent } = server(undefined, {
      credentialBoundSessions: true,
      headers: { "X-Request-Id": () => String(++next) },
    });
    await inSession(async () => {
      const [listed] = await Promise.all([
        client.getToolMetadata(),
        ...Array.from({ length: 6 }, (_, index) =>
          call(index % 2 ? "private" : "public", String(index)),
        ),
      ]);
      expect(listed.map((tool) => tool.name)).toEqual(["public", "private"]);
    });
    expect(sent("tools/call")).toHaveLength(6);
    const initializes = sent("initialize");
    for (const request of [...sent("tools/list"), ...sent("tools/call")]) {
      expect(request.session).not.toBeNull();
      expect(request.headers.get("x-request-id")).toBe(
        initializes[Number(request.session) - 1]?.headers.get("x-request-id"),
      );
    }
  });

  it.each(["HTTP 401", "auth challenge", "skill 401"])(
    "does not cancel an in-flight public call when another request gets a %s",
    async (kind) => {
      const publicCall = gate();
      const { client, call, sent } = server(
        async (request) => {
          if (request.params?.name === "public") await publicCall.wait();
          if (request.method === "skills/get") return status(401);
          if (request.params?.name !== "private") return undefined;
          return kind === "HTTP 401" ? status(401) : challenge(request);
        },
        {
          sessionful: false,
          skills: kind === "skill 401",
          credentialBoundSessions: kind === "skill 401",
        },
      );
      await client.getToolMetadata();
      const pending = settle(call());
      await publicCall.entered;
      const denied =
        kind === "skill 401"
          ? client.readSkill("guide", undefined, new AbortController().signal)
          : call("private");
      await expect(settle(denied)).resolves.toEqual(signInRequired);
      publicCall.release();
      await expect(pending).resolves.toEqual({ value: content });
      expect(sent("tools/call").filter((r) => r.params?.name === "public")).toHaveLength(1);
      expect(client.reusable).toBe(true);
    },
  );

  it("serves a scoped cache hit without replacing another scope's live tool session", async () => {
    let tenant = "tools";
    const { client, call, requests, sent } = server(
      (request) =>
        request.method === "skills/list"
          ? reply(request, { skills: [], ttlMs: 60_000 })
          : undefined,
      { skills: true, credentialBoundSessions: true, headers: { "X-Tenant": () => tenant } },
    );
    await inSession(async () => {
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
    expect(sent("initialize")).toHaveLength(3);
    expect(sent("tools/call").map((r) => r.session)).toEqual(["3", "3"]);
  });

  it("does not let a late challenge invalidate a replacement catalog", async () => {
    const late = gate();
    const { client, call, sent } = server(
      async (request) => {
        if (request.method === "skills/get") {
          await late.wait();
          return status(401);
        }
        if (request.params?.name === "private") return status(401);
      },
      { skills: true, credentialBoundSessions: true },
    );
    await client.getToolMetadata();
    const pending = settle(client.readSkill("guide", undefined, new AbortController().signal));
    await late.entered;
    await expect(settle(call("private"))).resolves.toEqual(signInRequired);
    await client.getToolMetadata();
    late.release();
    await expect(pending).resolves.toEqual(signInRequired);
    await call();
    expect(sent("initialize")).toHaveLength(2);
    expect(sent("tools/list")).toHaveLength(2);
  });

  it("keeps a stale anonymous listing out of the signed-in catalog", async () => {
    const anonymous = gate();
    let auth = "anonymous";
    const { client, sent } = server(
      async (request) => {
        if (request.method === "skills/list") return status(401);
        const name = request.headers.get("authorization");
        if (name === "anonymous") await anonymous.wait();
        return reply(request, { tools: [{ name, inputSchema: { type: "object" } }] });
      },
      {
        sessionful: false,
        skills: true,
        credentialBoundSessions: true,
        headers: { Authorization: () => auth },
      },
    );
    await inSession(async () => {
      const pending = client.getToolMetadata();
      await anonymous.entered;
      await expect(settle(client.listSkills())).resolves.toEqual(signInRequired);
      auth = "signed-in";
      const signedIn = await client.getToolMetadata();
      anonymous.release();
      expect((await pending)[0]?.name).toBe("anonymous");
      expect(signedIn[0]?.name).toBe(auth);
      expect(await client.getToolMetadata()).toEqual(signedIn);
      expect(sent("tools/list")).toHaveLength(2);
    });
  });

  it("evicts a bearer challenged on a cold call and lists again on a fresh session", async () => {
    const evict = vi.fn();
    let next = 0;
    const { client, call, sent } = server(
      (request) => (request.method === "tools/call" ? challenge(request) : undefined),
      {
        credentialBoundSessions: true,
        headers: { "x-request-id": () => String(++next) },
        authorization: app(async () => ({ token: "rejected" }), evict),
      },
    );
    await inSession(async () => {
      await expect(settle(call())).resolves.toEqual(signInRequired);
      expect(evict).toHaveBeenCalledOnce();
      await client.getToolMetadata();
    });
    expect(sent("tools/list").map((request) => request.session)).toEqual(["1", "3"]);
    expect(sent("tools/call").map((request) => request.session)).toEqual(["2"]);
  });

  it("reuses one replacement session for parallel calls after a bearer expires", async () => {
    let token = "expired";
    const { client, call, sent } = server(undefined, {
      credentialBoundSessions: true,
      authorization: app(async () => ({
        token,
        expiresAt: token === "expired" ? 0 : Date.now() + 60_000,
      })),
    });
    await inSession(async () => {
      await client.getToolMetadata();
      token = "fresh";
      await Promise.all([call("public", "one"), call("private", "two")]);
      await call("public", "three");
    });
    const calls = sent("tools/call");
    expect(calls.map((request) => request.headers.get("authorization"))).toEqual(
      Array(3).fill("Bearer fresh"),
    );
    expect(calls.map((request) => request.session)).toEqual(["2", "2", "2"]);
    expect(sent("initialize")).toHaveLength(2);
  });

  it("reuses the replacement session after refreshing a bearer rejected during a call", async () => {
    let token = "old";
    const { client, call, sent } = server(
      (request) =>
        request.method === "tools/call" && request.headers.get("authorization") === "Bearer old"
          ? status(401)
          : undefined,
      {
        credentialBoundSessions: true,
        authorization: app(
          async () => ({ token }),
          () => {
            token = "new";
          },
        ),
      },
    );
    await inSession(async () => {
      await client.getToolMetadata();
      await call("private");
      await call("public");
    });
    expect(sent("tools/call").map((request) => request.session)).toEqual(["1", "2", "2"]);
  });

  it("requests sign-in when the server rejects both the initial and refreshed bearer", async () => {
    let next = 0;
    const { call, sent } = server(
      (request) => (request.method === "tools/call" ? status(401) : undefined),
      {
        credentialBoundSessions: true,
        authorization: app(async () => ({ token: String(++next) })),
      },
    );
    await inSession(async () => {
      await expect(settle(call("private"))).resolves.toEqual(signInRequired);
    });
    expect(sent("tools/call").map((request) => request.headers.get("authorization"))).toEqual([
      "Bearer 1",
      "Bearer 2",
    ]);
    expect(sent("initialize")).toHaveLength(2);
  });

  it.each([
    { token: "the same", evictions: 1 },
    { token: "a rotated", evictions: 0 },
  ])("evicts a late-challenged bearer only when $token token is still cached", async (row) => {
    const late = gate();
    const evict = vi.fn();
    let id = "a";
    const same = row.evictions === 1;
    const { client, call } = server(
      async (request) => {
        if (request.params?.name !== "private") return undefined;
        await late.wait();
        return challenge(request);
      },
      {
        credentialBoundSessions: true,
        headers: { "x-request-id": () => id },
        authorization: app(
          async () => ({
            token: same ? "stable" : id,
            expiresAt: !same && id === "a" ? 0 : Date.now() + 60_000,
          }),
          evict,
        ),
      },
    );
    await inSession(async () => {
      await client.getToolMetadata();
      const challenged = settle(call("private"));
      await late.entered;
      id = "b";
      await call("public");
      late.release();
      await expect(challenged).resolves.toEqual(signInRequired);
    });
    expect(evict).toHaveBeenCalledTimes(row.evictions);
  });

  it("evicts the bearer used by a late tool challenge, not the handshake bearer", async () => {
    const late = gate();
    const evict = vi.fn();
    let token = "a";
    const { client, call, sent } = server(
      async (request) => {
        if (request.params?.name === "private") {
          await late.wait();
          return challenge(request);
        }
        if (request.method === "tools/call" && request.session === "1") return status(404);
      },
      {
        authorization: app(
          async () => ({ token, expiresAt: token === "a" ? 0 : Date.now() + 60_000 }),
          evict,
        ),
      },
    );
    await inSession(async () => {
      await client.getToolMetadata();
      token = "b";
      const pending = settle(call("private"));
      await late.entered;
      await call();
      late.release();
      await expect(pending).resolves.toEqual(signInRequired);
    });
    expect(sent("initialize")[0]?.headers.get("authorization")).toBe("Bearer a");
    expect(sent("tools/call")[0]?.headers.get("authorization")).toBe("Bearer b");
    expect(evict).toHaveBeenCalledOnce();
  });

  it("retries a late 404 from an expired session on the replacement session", async () => {
    const bothEntered = Promise.withResolvers<void>();
    const expire = {
      public: Promise.withResolvers<void>(),
      private: Promise.withResolvers<void>(),
    };
    const replacement = gate();
    const { client, call, sent } = server(async (request) => {
      if (request.method !== "tools/call") return undefined;
      const name = request.params?.name === "private" ? "private" : "public";
      if (request.session === "1") {
        if (sent("tools/call").length === 2) bothEntered.resolve();
        await expire[name].promise;
        return status(404);
      }
      if (name === "public") await replacement.wait();
      return undefined;
    });
    await client.getToolMetadata();
    const first = settle(call("public"));
    const late = settle(call("private"));
    await bothEntered.promise;
    expire.public.resolve();
    await replacement.entered;
    expire.private.resolve();
    await expect(late).resolves.toEqual({ value: content });
    replacement.release();
    await expect(first).resolves.toEqual({ value: content });
    expect(sent("tools/call").map((request) => request.session)).toEqual(["1", "1", "2", "2"]);
    expect(sent("initialize")).toHaveLength(2);
    expect(client.reusable).toBe(true);
  });

  it.each([200, 500])(
    "does not cancel or replay a concurrent mutation returning HTTP %s when a listing expires",
    async (code) => {
      const mutation = gate();
      const { client, call, sent } = server(async (request) => {
        if (request.method === "tools/call") {
          await mutation.wait();
          return code === 200 ? reply(request, content) : status(code);
        }
        if (
          request.method === "tools/list" &&
          request.session === "1" &&
          sent("tools/list").length > 1
        ) {
          return status(404);
        }
        return undefined;
      });
      await client.getToolMetadata();
      const pending = settle(call("public", "mutation"));
      await mutation.entered;
      await expect(client.getToolMetadata({ refresh: true })).resolves.toHaveLength(2);
      mutation.release();
      if (code === 200) await expect(pending).resolves.toEqual({ value: content });
      else await expect(pending).resolves.toHaveProperty("error.statusCode", 500);
      expect(sent("tools/call")).toHaveLength(1);
      expect(sent("initialize")).toHaveLength(2);
    },
  );

  it("retries an expired tool call once without multiplying through catalog reloads", async () => {
    const { call, sent } = server((request) =>
      request.method === "tools/call" ||
      (request.method === "tools/list" && request.session !== "1")
        ? status(404)
        : undefined,
    );
    await expect(call("public", "mutation")).rejects.toThrow(/404/u);
    expect(sent("initialize")).toHaveLength(2);
    expect(sent("tools/call")).toHaveLength(2);
  });

  it.each([
    { sessionful: true, attempts: 2 },
    { sessionful: false, attempts: 1 },
  ])("retries a 404 listing $attempts time(s) when sessionful is $sessionful", async (row) => {
    const { client, sent } = server(() => status(404), { sessionful: row.sessionful });
    await expect(client.getToolMetadata()).rejects.toThrow(/404/u);
    expect(sent("initialize")).toHaveLength(row.attempts);
    expect(sent("tools/list")).toHaveLength(row.attempts);
    if (row.sessionful) expect(client.reusable).toBe(false);
  });
});
