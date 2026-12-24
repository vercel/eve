import { afterEach, describe, expect, it, vi } from "vitest";
import { CALL_TOOL_NAME, SEARCH_TOOL_NAME } from "#protocol/catalog-tools.js";

import {
  type ApprovalContext,
  type ApprovalPolicy,
  resolveApprovalPolicy,
} from "#approval/definition.js";
import { evaluateApproval } from "#approval/evaluation.js";
import { ConnectionAuthorizationRequiredError } from "#connections/errors.js";
import { ContextContainer, contextStorage } from "#context/container.js";
import { AuthKey, SessionIdKey } from "#context/keys.js";
import { ConnectionRegistryKey } from "#context/keys.js";
import { isAuthorizationSignal, PendingAuthorizationResultKey } from "#harness/authorization.js";
import { CallbackBaseUrlKey } from "#execution/hitl/authorization-attempts.js";
import { McpConnectionClient } from "#connections/runtime/mcp-client.js";
import type { ConnectionRegistry } from "#shared/connection-registry.js";
import type { ResolvedConnectionDefinition } from "#compiler/types.js";
import { type ConnectionClient, defineInteractiveAuthorization } from "#shared/connection-types.js";

import { catalogAgent, nativeCatalog } from "#testing/catalog-fixtures.js";
import { EVENT_SUBSCRIBE_ACTION } from "#execution/subscriptions/actions.js";
import { runConnectionEventAction } from "./connection-entry.js";
import { SessionAgentKey } from "#execution/session/runtime-context-keys.js";

const URL = "https://kennel.example.com/mcp";
const TOKEN = "signed-in-token";

type ServerMode =
  | "public-list-401"
  | "public-list-meta"
  | "token-everywhere"
  | "private-skills"
  | "broken-tools"
  | "broken-skills";

interface SeenRequest {
  readonly authorization: string | null;
  readonly method: string;
}

async function setup(
  mode: ServerMode,
  approval?: ApprovalPolicy,
  agentApproval?: ApprovalPolicy,
  setupOptions: { readonly beforeComplete?: () => Promise<void> } = {},
) {
  const seen: SeenRequest[] = [];
  const hasSkills =
    mode === "private-skills" || mode === "broken-skills" || mode === "broken-tools";
  vi.stubGlobal("fetch", async (input: string | globalThis.URL | Request, init?: RequestInit) => {
    const request = new Request(input, init);
    if (request.method !== "POST") return new Response(null, { status: 405 });
    const authorization = request.headers.get("authorization");
    const message = (await request.json()) as {
      id?: number;
      method: string;
      params?: { name?: string };
    };
    seen.push({ authorization, method: message.method });
    const signedIn = authorization === `Bearer ${TOKEN}`;
    if (!signedIn && mode === "token-everywhere") {
      return new Response("Unauthorized", { status: 401 });
    }
    if (message.id === undefined) return new Response(null, { status: 202 });
    const reply = (result: unknown) => Response.json({ jsonrpc: "2.0", id: message.id, result });
    switch (message.method) {
      case "initialize":
        return reply({
          capabilities: hasSkills
            ? {
                ...(mode !== "private-skills" && { tools: {} }),
                resources: {},
                extensions: { "io.modelcontextprotocol/skills": {} },
              }
            : { tools: {} },
          protocolVersion: "2025-06-18",
          serverInfo: { name: "kennel", version: "1.0.0" },
        });
      case "skills/list":
        if (mode === "broken-skills") return new Response("Forbidden", { status: 403 });
        if (!signedIn) return new Response("Unauthorized", { status: 401 });
        return reply({
          skills: [
            {
              uri: "skill://care/SKILL.md",
              frontmatter: { name: "care", description: "Pet care" },
              resources: [
                { uri: "skill://care/SKILL.md", size: 0, digest: `sha256:${"0".repeat(64)}` },
              ],
            },
          ],
        });
      case "tools/list":
        if (mode === "broken-tools") return new Response("Forbidden", { status: 403 });
        return reply({
          tools: [
            { name: "find_pet", description: "Find a pet.", inputSchema: { type: "object" } },
            { name: "pet_invoice", description: "A pet's bill.", inputSchema: { type: "object" } },
          ],
        });
      case "tools/call": {
        if (message.params?.name === "pet_invoice" && !signedIn) {
          if (mode === "public-list-401") return new Response("Unauthorized", { status: 401 });
          return reply({
            _meta: { "mcp/www_authenticate": [`Bearer resource_metadata="${URL}/.well-known"`] },
            content: [{ type: "text", text: "Sign in to see invoices." }],
            isError: true,
          });
        }
        return reply({ content: [{ type: "text", text: `${message.params?.name} ok` }] });
      }
      default:
        return Response.json({
          jsonrpc: "2.0",
          id: message.id,
          error: { code: -32601, message: "Method not found" },
        });
    }
  });

  let token: string | undefined;
  let instanceId: string | undefined;
  const startAuthorization = vi.fn(async ({ callbackUrl }: { callbackUrl: string }) => ({
    challenge: { url: `https://idp.example.com/authorize?redirect=${callbackUrl}` },
  }));
  const completeAuthorization = vi.fn(async () => {
    await setupOptions.beforeComplete?.();
    token = TOKEN;
    return { token };
  });
  const connection = {
    ...(approval !== undefined && { approval }),
    authorization: defineInteractiveAuthorization({
      getToken: async () => {
        if (token === undefined) throw new ConnectionAuthorizationRequiredError("kennel");
        return { token };
      },
      startAuthorization,
      completeAuthorization,
    }),
    connectionName: "kennel",
    description: "Pet boarding.",
    get instanceId() {
      return instanceId;
    },
    protocol: "mcp",
    protocolVersionDiscovery: false,
    skills: hasSkills,
    url: URL,
  } as ResolvedConnectionDefinition;

  const subscribeUpstream = vi.fn(async () => {
    if (token === undefined) throw new ConnectionAuthorizationRequiredError("kennel");
    return { subscribed: true };
  });
  const clients = new Map<string, ConnectionClient>();
  const registry: ConnectionRegistry = {
    dispose: async () => {
      await Promise.all([...clients.values()].map((client) => client.close()));
    },
    getClient: (name) => {
      let client = clients.get(name);
      if (client === undefined) {
        client = new McpConnectionClient(connection);
        Object.defineProperty(client, "eventActions", {
          value: { execute: subscribeUpstream, list: async () => [] },
        });
        clients.set(name, client);
      }
      return client;
    },
    getConnectionApproval: () => undefined,
    getConnectionNames: () => ["kennel"],
    getConnections: () => [connection],
  };
  registries.push(registry);

  const ctx = new ContextContainer();
  ctx.set(AuthKey, {
    attributes: {},
    authenticator: "test",
    principalId: "alice",
    principalType: "user",
  });
  ctx.set(SessionIdKey, "mcp-sign-in");
  ctx.set(CallbackBaseUrlKey, "https://agent.example.com");
  ctx.set(ConnectionRegistryKey, registry);
  ctx.set(SessionAgentKey, catalogAgent({ connections: [connection] }));
  const catalog = await nativeCatalog({ agentTools: new Map(), ctx, endsTurn: true, session: {} });
  const options = { ctx, messages: [], toolCallId: "call-1" };
  const resolve = (tool: string, input: object) => {
    const resolved = catalog.resolve({ input: { input, name: tool }, toolName: CALL_TOOL_NAME });
    if (resolved === undefined) throw new Error(`execute could not resolve "${tool}".`);
    return resolved;
  };

  return {
    client: () => registry.getClient("kennel"),
    completeAuthorization,
    seen,
    startAuthorization,
    switchInstance: (id: string) => {
      instanceId = id;
    },
    subscribe: () =>
      contextStorage.run(ctx, () =>
        runConnectionEventAction(
          registry,
          connection,
          EVENT_SUBSCRIBE_ACTION,
          {},
          options,
          agentApproval,
        ),
      ),
    search: (query: string) =>
      contextStorage.run(ctx, () =>
        catalog.advertised.get(SEARCH_TOOL_NAME)!.execute!(
          { query },
          { ...options, toolDirectory: catalog.directory },
        ),
      ),
    approve: (tool: string, { recheck = false } = {}) => {
      const { definition } = resolve(tool, {});
      const context: ApprovalContext = {
        abortSignal: new AbortController().signal,
        callId: options.toolCallId,
        getSandbox: () => Promise.reject(new Error("Approval never opens a sandbox.")),
        session: {} as ApprovalContext["session"],
        toolInput: {},
        toolName: definition.name,
      };
      return contextStorage.run(ctx, () =>
        evaluateApproval(resolveApprovalPolicy(definition.approval!), context, { recheck }),
      );
    },
    execute: (tool: string, input: object = {}, hideSkills = false) => {
      const resolved = resolve(tool, input);
      return contextStorage.run(ctx, () =>
        resolved.definition.execute!(resolved.call.input, {
          ...options,
          toolDirectory: hideSkills
            ? {
                ...catalog.directory,
                has: (name: string) => name !== "eve__skill" && catalog.directory.has(name),
              }
            : catalog.directory,
        }),
      );
    },
    finishSignIn: () =>
      ctx.set(PendingAuthorizationResultKey, [
        {
          callback: { method: "GET", params: { code: "ok" } },
          hookUrl: "https://agent.example.com/callback",
          name: "kennel",
        },
      ]),
  };
}

const registries: ConnectionRegistry[] = [];

afterEach(async () => {
  await Promise.all(registries.splice(0).map((registry) => registry.dispose()));
  vi.unstubAllGlobals();
});

describe("MCP connections sign in only when the server asks", () => {
  it("keeps tools usable when skills are unavailable and skips hidden skills during sign-in", async () => {
    const kennel = await setup("broken-skills");
    await expect(kennel.execute("kennel", {}, true)).resolves.toContain("available");
    expect(kennel.seen.some((request) => request.method === "skills/list")).toBe(false);
    await expect(kennel.execute("kennel")).resolves.toContain("available");
    expect(kennel.seen.some((request) => request.method === "skills/list")).toBe(true);
    await expect(kennel.execute("kennel__find_pet")).resolves.toBe("find_pet ok");
  });

  it("can sign in for skills even when the tool catalog returns 403", async () => {
    const kennel = await setup("broken-tools");
    expect(await kennel.search("kennel__")).toMatchObject({
      results: [{ tool: "kennel" }],
      unavailable: [{ connection: "kennel" }],
    });
    expect(isAuthorizationSignal(await kennel.execute("kennel"))).toBe(true);
    kennel.finishSignIn();
    await expect(kennel.execute("kennel")).resolves.toContain("Signed in");
    expect(await kennel.search("kennel__")).toMatchObject({
      results: [{ skill: "kennel__care" }],
      searched: 1,
      unavailable: [{ connection: "kennel" }],
    });
  });

  it("starts sign-in when only the skill catalog needs a token", async () => {
    const kennel = await setup("private-skills");
    expect(await kennel.search("kennel__")).toMatchObject({ results: [{ tool: "kennel" }] });
    expect(isAuthorizationSignal(await kennel.execute("kennel"))).toBe(true);
    kennel.finishSignIn();
    await kennel.execute("kennel");
    expect(await kennel.search("kennel__")).toMatchObject({ results: [{ skill: "kennel__care" }] });
  });

  it("searches a server that lists its tools anonymously, with no prompt and no sign-in result", async () => {
    const kennel = await setup("public-list-401");

    const output = await kennel.search("kennel");

    expect(output).toEqual({
      remaining: 0,
      results: [
        expect.objectContaining({ tool: "kennel__find_pet" }),
        expect.objectContaining({ tool: "kennel__pet_invoice" }),
      ],
      searched: 2,
    });
    expect(kennel.startAuthorization).not.toHaveBeenCalled();
    expect(kennel.seen.every((request) => request.authorization === null)).toBe(true);
  });

  it.each(["public-list-401", "public-list-meta"] as const)(
    "%s: runs a public tool anonymously, then signs in for a protected tool and calls it with the token",
    async (mode) => {
      const kennel = await setup(mode);

      expect(await kennel.execute("kennel__find_pet")).toBe("find_pet ok");
      expect(kennel.startAuthorization).not.toHaveBeenCalled();

      const parked = await kennel.execute("kennel__pet_invoice");
      expect(isAuthorizationSignal(parked)).toBe(true);
      expect(parked).toMatchObject({ challenges: [{ name: "kennel" }] });
      expect(kennel.startAuthorization).toHaveBeenCalledOnce();

      kennel.finishSignIn();
      const before = kennel.seen.length;
      expect(await kennel.execute("kennel__pet_invoice")).toBe("pet_invoice ok");
      const resumed = kennel.seen.slice(before);
      expect(resumed.map((request) => request.method)).toContain("initialize");
      expect(resumed.every((request) => request.authorization === `Bearer ${TOKEN}`)).toBe(true);
      expect(kennel.startAuthorization).toHaveBeenCalledOnce();
    },
  );

  it("reconnects with the token after sign-in, even when a public call reopened an anonymous connection", async () => {
    const kennel = await setup("public-list-401");
    await kennel.execute("kennel__pet_invoice");
    expect(await kennel.execute("kennel__find_pet")).toBe("find_pet ok");

    kennel.finishSignIn();
    const before = kennel.seen.length;

    expect(await kennel.execute("kennel__pet_invoice")).toBe("pet_invoice ok");
    const resumed = kennel.seen.slice(before);
    expect(resumed[0]).toEqual({ authorization: `Bearer ${TOKEN}`, method: "initialize" });
    expect(resumed.every((request) => request.authorization === `Bearer ${TOKEN}`)).toBe(true);
    expect(kennel.startAuthorization).toHaveBeenCalledOnce();
  });

  it("shares one async sign-in across parallel MCP calls and closes the shared client once before either resumes", async () => {
    let releaseExchange!: () => void;
    const exchangeGate = new Promise<void>((resolve) => {
      releaseExchange = resolve;
    });
    const kennel = await setup("public-list-401", undefined, undefined, {
      beforeComplete: () => exchangeGate,
    });
    expect(isAuthorizationSignal(await kennel.execute("kennel__pet_invoice"))).toBe(true);
    expect(await kennel.execute("kennel__find_pet")).toBe("find_pet ok");

    const client = kennel.client();
    const originalClose = client.close.bind(client);
    const order: string[] = [];
    const closeSpy = vi.spyOn(client, "close").mockImplementation(async () => {
      order.push("close:start");
      await new Promise((resolve) => setTimeout(resolve, 10));
      await originalClose();
      order.push("close:end");
    });

    kennel.finishSignIn();
    const before = kennel.seen.length;
    const first = (async () => {
      const result = await kennel.execute("kennel__pet_invoice");
      order.push("first:done");
      return result;
    })();
    const second = (async () => {
      const result = await kennel.execute("kennel__pet_invoice");
      order.push("second:done");
      return result;
    })();

    await new Promise((resolve) => setTimeout(resolve, 15));
    expect(kennel.seen.slice(before)).toEqual([]);
    releaseExchange();
    const [firstResult, secondResult] = await Promise.all([first, second]);

    expect(firstResult).toBe("pet_invoice ok");
    expect(secondResult).toBe("pet_invoice ok");
    expect(kennel.completeAuthorization).toHaveBeenCalledOnce();
    expect(kennel.startAuthorization).toHaveBeenCalledOnce();
    expect(closeSpy).toHaveBeenCalledOnce();
    expect(order.slice(0, 2)).toEqual(["close:start", "close:end"]);
    const resumed = kennel.seen.slice(before);
    expect(resumed[0]).toEqual({ authorization: `Bearer ${TOKEN}`, method: "initialize" });
    expect(resumed.every((request) => request.authorization === `Bearer ${TOKEN}`)).toBe(true);
  });

  it("finds a server that rejects anonymous listing as its sign-in result, which signs in", async () => {
    const kennel = await setup("token-everywhere");

    expect(await kennel.search("kennel__")).toEqual({
      remaining: 0,
      results: [
        {
          description: "Sign in to use the Kennel tools: Pet boarding.",
          signature: "kennel(input: {}): Promise<unknown>",
          tool: "kennel",
        },
      ],
      searched: 1,
    });
    expect(kennel.startAuthorization).not.toHaveBeenCalled();

    expect(isAuthorizationSignal(await kennel.execute("kennel"))).toBe(true);
    kennel.finishSignIn();
    expect(await kennel.execute("kennel")).toBe(
      'Signed in to Kennel. Find the Kennel tools with eve__search({ query: "kennel__" }).',
    );
    expect(await kennel.search("kennel__")).toMatchObject({
      results: [{ tool: "kennel__find_pet" }, { tool: "kennel__pet_invoice" }],
      searched: 2,
    });
  });
});

describe("subscribing through a connection that needs sign-in", () => {
  it("answers with the sign-in request instead of failing, then subscribes once signed in", async () => {
    const kennel = await setup("public-list-401");

    const parked = await kennel.subscribe();
    expect(isAuthorizationSignal(parked)).toBe(true);
    expect(parked).toMatchObject({ challenges: [{ name: "kennel" }] });
    expect(kennel.startAuthorization).toHaveBeenCalledOnce();

    kennel.finishSignIn();
    expect(await kennel.subscribe()).toEqual({ subscribed: true });
    expect(kennel.startAuthorization).toHaveBeenCalledOnce();
  });
});

describe("a connection call with an approval policy runs after the sign-in it stopped for", () => {
  it("when the policy approved it without asking a person", async () => {
    const kennel = await setup("public-list-401", () => "approved");

    expect(await kennel.approve("kennel__pet_invoice")).toMatchObject({ denied: false });
    expect(isAuthorizationSignal(await kennel.execute("kennel__pet_invoice"))).toBe(true);

    kennel.finishSignIn();
    expect(await kennel.approve("kennel__pet_invoice", { recheck: true })).toMatchObject({
      denied: false,
    });
    expect(await kennel.execute("kennel__pet_invoice")).toBe("pet_invoice ok");
  });

  it("when a person approved it", async () => {
    const kennel = await setup("public-list-401", () => "user-approval");

    expect(await kennel.approve("kennel__pet_invoice")).toMatchObject({ awaitsPerson: true });
    expect(await kennel.approve("kennel__pet_invoice", { recheck: true })).toMatchObject({
      denied: false,
    });
    expect(isAuthorizationSignal(await kennel.execute("kennel__pet_invoice"))).toBe(true);

    kennel.finishSignIn();
    expect(await kennel.approve("kennel__pet_invoice", { recheck: true })).toMatchObject({
      denied: false,
    });
    expect(await kennel.execute("kennel__pet_invoice")).toBe("pet_invoice ok");
  });

  it("unless its connection resolves to another instance by then", async () => {
    const kennel = await setup("public-list-401", () => "approved");

    await kennel.approve("kennel__pet_invoice");
    expect(isAuthorizationSignal(await kennel.execute("kennel__pet_invoice"))).toBe(true);

    kennel.finishSignIn();
    kennel.switchInstance("kennel-bob");
    await kennel.approve("kennel__pet_invoice", { recheck: true });
    await expect(kennel.execute("kennel__pet_invoice")).rejects.toThrow(
      "The connection for this tool call changed or is unavailable.",
    );
  });
});

describe("a subscribe call that only the agent's approval gates", () => {
  it("runs after the sign-in it stopped for when its connection is unchanged", async () => {
    const kennel = await setup("public-list-401", undefined, () => "user-approval");

    expect(isAuthorizationSignal(await kennel.subscribe())).toBe(true);

    kennel.finishSignIn();
    expect(await kennel.subscribe()).toEqual({ subscribed: true });
  });

  it("is refused after the sign-in when its connection resolves to another instance by then", async () => {
    const kennel = await setup("public-list-401", undefined, () => "user-approval");

    expect(isAuthorizationSignal(await kennel.subscribe())).toBe(true);

    kennel.finishSignIn();
    kennel.switchInstance("kennel-bob");
    await expect(kennel.subscribe()).rejects.toThrow(
      "The connection for this tool call changed or is unavailable.",
    );
  });
});
