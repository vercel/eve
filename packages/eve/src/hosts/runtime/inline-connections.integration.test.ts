import { sessionTables } from "#protocol/session-projection/session-view.js";
import { createServer, type Server } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  ConnectionAuthorizationFailedError,
  ConnectionAuthorizationRequiredError,
  defineInteractiveAuthorization,
  defineMcpClientConnection,
  defineOpenAPIConnection,
} from "#public/connections/index.js";
import { memory } from "#hosts/runtime/fenced-strategy.js";
import { createFetchHandler } from "#hosts/runtime/fetch-handler.js";
import { createAgent } from "#hosts/runtime/server-runtime.js";
import { vercel } from "#hosts/runtime/world-strategy.js";
import { normalizeAgentDefinition } from "#internal/authored-definition/core.js";
import { createScriptedModel } from "#testing/scripted-model.js";
import { defineTool } from "#tools/definition.js";
import { z } from "zod";

const dirs: string[] = [];
const servers: Server[] = [];
const runtimes: ReturnType<typeof createAgent>[] = [];
const closedRuntimes = new WeakSet<object>();

const mktemp = (prefix: string) => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
};

function trackRuntime(runtime: ReturnType<typeof createAgent>): void {
  runtimes.push(runtime);
}

async function closeRuntime(runtime: ReturnType<typeof createAgent>): Promise<void> {
  if (closedRuntimes.has(runtime)) return;
  closedRuntimes.add(runtime);
  await runtime.close();
}

async function startApiServer(options: { readonly requiredToken?: string } = {}) {
  const receivedHeaders: (string | undefined)[] = [];
  const server = createServer((req, res) => {
    receivedHeaders.push(req.headers.authorization);
    if (
      options.requiredToken !== undefined &&
      req.headers.authorization !== `Bearer ${options.requiredToken}`
    ) {
      res.writeHead(401, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "unauthorized" }));
      return;
    }
    if (req.url === "/accounts/acme") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ id: "acme", plan: "enterprise", seats: 42 }));
      return;
    }
    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "not_found" }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  servers.push(server);
  const { port } = server.address() as AddressInfo;
  return { baseUrl: `http://127.0.0.1:${port}`, receivedHeaders };
}

const CRM_OPENAPI_SPEC = {
  info: { title: "CRM API", version: "1.0.0" },
  openapi: "3.0.3",
  paths: {
    "/accounts/{accountId}": {
      get: {
        description: "Fetch account metadata by ID.",
        operationId: "getAccount",
        parameters: [
          {
            in: "path",
            name: "accountId",
            required: true,
            schema: { type: "string" },
          },
        ],
        responses: {
          "200": { description: "Account JSON" },
        },
        summary: "Get account",
      },
    },
  },
};

afterEach(async () => {
  for (const runtime of runtimes.splice(0).reverse()) {
    await closeRuntime(runtime).catch(() => undefined);
  }
  for (const server of servers.splice(0)) {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  for (const dir of dirs.splice(0)) rmSync(dir, { force: true, recursive: true });
});

async function waitFor<T>(fn: () => Promise<T | undefined>, timeoutMs = 10_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await fn();
    if (value !== undefined) return value;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error("Timed out waiting for condition.");
}

describe("inline connections and OAuth callback parity on createRuntime", () => {
  it("discovers and invokes inline OpenAPI connection tools via eve__search and eve__tool", async () => {
    const api = await startApiServer();
    let step = 0;
    const scripted = createScriptedModel(() => {
      step += 1;
      if (step === 1) {
        return {
          toolCall: {
            id: "s-1",
            input: { query: "account" },
            name: "eve__search",
          },
        };
      }
      if (step === 2) {
        return {
          toolCall: {
            id: "c-1",
            input: { input: { accountId: "acme" }, name: "crm__getAccount" },
            name: "eve__tool",
          },
        };
      }
      return "Acme is on the enterprise plan with 42 seats.";
    });

    const rt = createAgent(
      {
        connections: {
          crm: defineOpenAPIConnection({
            baseUrl: api.baseUrl,
            description: "Customer CRM account records.",
            spec: CRM_OPENAPI_SPEC,
          }),
        },
        instructions: "Use the CRM connection.",
        model: scripted.model,
        modelContextWindowTokens: 128_000,
      },
      { storage: memory() },
    );
    trackRuntime(rt);

    const result = await (await rt.session("s-conn").send("Look up acme")).result();
    expect(result.status).toBe("completed");
    expect(result.reply).toBe("Acme is on the enterprise plan with 42 seats.");
    const toolResultMessage = JSON.stringify(scripted.calls[2]?.prompt.at(-1) ?? "");
    expect(toolResultMessage).toContain("enterprise");
    expect(toolResultMessage).toContain("42");
    await closeRuntime(rt);
  });

  it("parks on interactive OAuth sign-in, rejects forged callbacks, and resumes via createFetchHandler callback on memory()", async () => {
    const api = await startApiServer({ requiredToken: "tok_code-77" });
    const tokenStore = new Map<string, string>();
    const completeCalls: { readonly code?: string; readonly verifier?: string }[] = [];

    const crmConnection = defineOpenAPIConnection({
      auth: defineInteractiveAuthorization<{ readonly verifier: string }>({
        async completeAuthorization({ callback, principal, resume }) {
          completeCalls.push({ code: callback.params.code, verifier: resume?.verifier });
          const token = `tok_${callback.params.code ?? "missing"}`;
          const key = principal.type === "user" ? principal.id : "app";
          tokenStore.set(key, token);
          return { token };
        },
        async getToken({ principal }) {
          const key = principal.type === "user" ? principal.id : "app";
          const token = tokenStore.get(key);
          if (token === undefined) {
            throw new ConnectionAuthorizationRequiredError("crm");
          }
          return { token };
        },
        async startAuthorization({ callbackUrl }) {
          return {
            challenge: {
              kind: "oauth",
              url: `https://oauth.example.test/authorize?redirect_uri=${encodeURIComponent(callbackUrl)}`,
            },
            resume: { verifier: "pkce-v1" },
          };
        },
      }),
      baseUrl: api.baseUrl,
      description: "Authenticated CRM API.",
      spec: CRM_OPENAPI_SPEC,
    });

    let step = 0;
    const scripted = createScriptedModel(() => {
      step += 1;
      if (step === 1) {
        return {
          toolCall: {
            id: "c-1",
            input: { input: { accountId: "acme" }, name: "crm__getAccount" },
            name: "eve__tool",
          },
        };
      }
      return "Authenticated CRM fetch complete: enterprise.";
    });

    const rt = createAgent(
      {
        connections: { crm: crmConnection },
        instructions: "Look up CRM accounts.",
        model: scripted.model,
        modelContextWindowTokens: 128_000,
      },
      { storage: memory() },
    );
    trackRuntime(rt);

    const handler = createFetchHandler(rt, {
      authorize: (req) =>
        req.headers.get("authorization") === "Bearer alice-jwt"
          ? { id: "user_alice", name: "Alice" }
          : null,
      basePath: "/api/agent",
      canAccessSession: "any",
    });

    const startRes = await handler(
      new Request("https://app.example.test/api/agent/eve/v1/session", {
        body: JSON.stringify({ message: "Fetch acme account", sessionId: "s-oauth-mem" }),
        headers: {
          authorization: "Bearer alice-jwt",
          "content-type": "application/json",
        },
        method: "POST",
      }),
    );
    expect(startRes.status).toBe(202);

    const pendingSignIn = await waitFor(async () => {
      const snap = await rt.session("s-oauth-mem").snapshot();
      return snap.pending.find((item) => item.request.kind === "sign-in");
    });

    const authorizeUrl = pendingSignIn.request.signIn?.url;
    expect(authorizeUrl).toBeDefined();
    const callbackUrl = new URL(authorizeUrl!).searchParams.get("redirect_uri");
    expect(callbackUrl).toBeDefined();
    expect(callbackUrl).toContain(
      "https://app.example.test/api/agent/eve/v1/connections/crm/callback/",
    );

    const forgedUrl = callbackUrl!.replace(/\/callback\/[^/]+\//, "/callback/forged-attempt/");
    const forgedRes = await handler(new Request(`${forgedUrl}?code=bad`, { method: "GET" }));
    expect(forgedRes.status).toBe(404);

    const deterministicUrl = callbackUrl!.replace(
      /\/callback\/([^/]+)\/[^/]+$/,
      `/callback/$1/${encodeURIComponent("eve:inbox:v1:eve:session:s-oauth-mem:inbox")}`,
    );
    const deterministicRes = await handler(
      new Request(`${deterministicUrl}?error=access_denied`, { method: "GET" }),
    );
    expect(deterministicRes.status).toBe(404);

    const wrongSecretUrl = callbackUrl!.replace(
      /\/callback\/([^/]+)\/[^/]+$/,
      `/callback/$1/${encodeURIComponent("eve:sign-in:v1:session:s-oauth-mem:wrongsecret0123456789")}`,
    );
    const wrongSecretRes = await handler(
      new Request(`${wrongSecretUrl}?error=access_denied`, { method: "GET" }),
    );
    expect(wrongSecretRes.status).toBe(404);
    expect((await rt.session("s-oauth-mem").snapshot()).pending).toHaveLength(1);

    const callbackRes = await handler(
      new Request(`${callbackUrl!}?code=code-77`, { method: "GET" }),
    );
    expect(callbackRes.status).toBe(200);
    expect(callbackRes.headers.get("content-type")).toContain("text/html");

    const completedSnapshot = await waitFor(async () => {
      const snap = await rt.session("s-oauth-mem").snapshot();
      const latestTurnId = sessionTables(snap.view).session.latestTurnId;
      if (latestTurnId === undefined) return undefined;
      const turn = sessionTables(snap.view).turns[latestTurnId];
      return turn?.status === "settled" ? snap : undefined;
    });

    expect(completeCalls).toEqual([{ code: "code-77", verifier: "pkce-v1" }]);
    expect(api.receivedHeaders).toContain("Bearer tok_code-77");
    expect(completedSnapshot.pending).toHaveLength(0);
    const toolResult = JSON.stringify(scripted.calls[1]?.prompt.at(-1) ?? "");
    expect(toolResult).toContain("enterprise");

    await closeRuntime(rt);
  });

  it("settles external access_denied callbacks as declined without invoking completeAuthorization while verifying OAuth state on external code callbacks", async () => {
    const api = await startApiServer({ requiredToken: "tok_unused" });
    const seenCallbacks: {
      readonly code?: string;
      readonly error?: string;
      readonly state?: string;
    }[] = [];

    const crmConnection = defineOpenAPIConnection({
      auth: defineInteractiveAuthorization<{ readonly state: string }>({
        async completeAuthorization({ callback, resume }) {
          seenCallbacks.push({
            code: callback.params.code,
            error: callback.params.error,
            state: callback.params.state,
          });
          if (callback.params.state !== resume?.state) {
            throw new ConnectionAuthorizationFailedError("crm", {
              message: "Invalid OAuth state.",
              reason: "invalid_state",
              retryable: true,
            });
          }
          if (callback.params.code === undefined) {
            throw new Error("OAuth code is missing.");
          }
          return { token: "tok_ok" };
        },
        async getToken() {
          throw new ConnectionAuthorizationRequiredError("crm");
        },
        async startAuthorization({ callbackUrl }) {
          return {
            challenge: {
              kind: "oauth",
              url: `https://oauth.example.test/authorize?state=expected-state&redirect_uri=${encodeURIComponent(callbackUrl)}`,
            },
            resume: { state: "expected-state" },
          };
        },
      }),
      baseUrl: api.baseUrl,
      description: "Authenticated CRM API.",
      spec: CRM_OPENAPI_SPEC,
    });

    const scripted = createScriptedModel([
      {
        toolCall: {
          id: "c-decline-1",
          input: { input: { accountId: "acme" }, name: "crm__getAccount" },
          name: "eve__tool",
        },
      },
      "Handled decline.",
      {
        toolCall: {
          id: "c-state-1",
          input: { input: { accountId: "acme" }, name: "crm__getAccount" },
          name: "eve__tool",
        },
      },
      "Handled invalid state.",
    ]);

    const rt = createAgent(
      {
        connections: { crm: crmConnection },
        instructions: "Look up CRM accounts.",
        model: scripted.model,
        modelContextWindowTokens: 128_000,
      },
      { storage: memory() },
    );
    trackRuntime(rt);

    const handler = createFetchHandler(rt, {
      authorize: () => ({ id: "user_alice", name: "Alice" }),
      basePath: "/api/agent",
      canAccessSession: "any",
    });

    const declineStart = await handler(
      new Request("https://app.example.test/api/agent/eve/v1/session", {
        body: JSON.stringify({ message: "Fetch acme account", sessionId: "s-oauth-decline" }),
        headers: { "content-type": "application/json" },
        method: "POST",
      }),
    );
    expect(declineStart.status).toBe(202);

    const declinedSignIn = await waitFor(async () => {
      const snap = await rt.session("s-oauth-decline").snapshot();
      return snap.pending.find((item) => item.request.kind === "sign-in");
    });

    const declineCallbackUrl = new URL(declinedSignIn.request.signIn!.url!).searchParams.get(
      "redirect_uri",
    )!;
    const declineRes = await handler(
      new Request(`${declineCallbackUrl}?error=access_denied`, { method: "GET" }),
    );
    expect(declineRes.status).toBe(200);

    const declinedSnapshot = await waitFor(async () => {
      const snap = await rt.session("s-oauth-decline").snapshot();
      const latestTurnId = sessionTables(snap.view).session.latestTurnId;
      if (latestTurnId === undefined) return undefined;
      const turn = sessionTables(snap.view).turns[latestTurnId];
      return turn?.status === "settled" ? snap : undefined;
    });

    expect(seenCallbacks).toEqual([]);
    const declinedInteraction = sessionTables(declinedSnapshot.view).interactions[
      declinedSignIn.interactionId
    ];
    expect(declinedInteraction?.outcome).toBe("declined");
    expect(declinedInteraction?.reason).toBe("access_denied");

    const startRes = await handler(
      new Request("https://app.example.test/api/agent/eve/v1/session", {
        body: JSON.stringify({ message: "Fetch acme account", sessionId: "s-oauth-state" }),
        headers: { "content-type": "application/json" },
        method: "POST",
      }),
    );
    expect(startRes.status).toBe(202);

    const pendingSignIn = await waitFor(async () => {
      const snap = await rt.session("s-oauth-state").snapshot();
      return snap.pending.find((item) => item.request.kind === "sign-in");
    });

    const callbackUrl = new URL(pendingSignIn.request.signIn!.url!).searchParams.get(
      "redirect_uri",
    )!;
    const unverifiedRes = await handler(
      new Request(`${callbackUrl}?code=unverified-code&state=wrong-state`, { method: "GET" }),
    );
    expect(unverifiedRes.status).toBe(200);

    const settledSnapshot = await waitFor(async () => {
      const snap = await rt.session("s-oauth-state").snapshot();
      const latestTurnId = sessionTables(snap.view).session.latestTurnId;
      if (latestTurnId === undefined) return undefined;
      const turn = sessionTables(snap.view).turns[latestTurnId];
      return turn?.status === "settled" ? snap : undefined;
    });

    expect(seenCallbacks).toEqual([
      { code: "unverified-code", error: undefined, state: "wrong-state" },
    ]);
    const interaction = sessionTables(settledSnapshot.view).interactions[
      pendingSignIn.interactionId
    ];
    expect(interaction?.outcome).toBe("failed");
    expect(interaction?.reason).toBe("invalid_state");

    await closeRuntime(rt);
  });

  it("parks and resumes interactive OAuth sign-in on vercel({ dataDir })", async () => {
    const dataDir = mktemp("eve-p3-world-oauth-");
    const api = await startApiServer({ requiredToken: "tok_world-99" });
    const tokenStore = new Map<string, string>();

    const crmConnection = defineOpenAPIConnection({
      auth: defineInteractiveAuthorization<{ readonly state: string }>({
        async completeAuthorization({ callback, principal }) {
          const token = `tok_${callback.params.code ?? "missing"}`;
          const key = principal.type === "user" ? principal.id : "app";
          tokenStore.set(key, token);
          return { token };
        },
        async getToken({ principal }) {
          const key = principal.type === "user" ? principal.id : "app";
          const token = tokenStore.get(key);
          if (token === undefined) {
            throw new ConnectionAuthorizationRequiredError("crm");
          }
          return { token };
        },
        async startAuthorization({ callbackUrl }) {
          return {
            challenge: {
              kind: "oauth",
              url: `https://oauth.example.test/authorize?redirect_uri=${encodeURIComponent(callbackUrl)}`,
            },
            resume: { state: "world-st" },
          };
        },
      }),
      baseUrl: api.baseUrl,
      description: "Authenticated CRM API on World.",
      spec: CRM_OPENAPI_SPEC,
    });

    let step = 0;
    const scripted = createScriptedModel(() => {
      step += 1;
      if (step === 1) {
        return {
          toolCall: {
            id: "c-world-1",
            input: { input: { accountId: "acme" }, name: "crm__getAccount" },
            name: "eve__tool",
          },
        };
      }
      return "World OAuth complete.";
    });

    const rt = createAgent(
      {
        connections: { crm: crmConnection },
        instructions: "Look up CRM accounts.",
        model: scripted.model,
        modelContextWindowTokens: 128_000,
      },
      { callbackBaseUrl: "https://world-app.test", storage: vercel({ dataDir }) },
    );
    trackRuntime(rt);

    const handler = createFetchHandler(rt, { public: true });

    const delivery = await rt.session("s-oauth-world").send("Fetch acme", {
      auth: {
        attributes: {},
        authenticator: "runtime",
        principalId: "user_bob",
        principalType: "user",
        subject: "user_bob",
      },
    });
    const parked = await delivery.result();
    expect(parked.status).toBe("awaiting-input");
    const authorizeUrl = parked.interactions[0]?.request.signIn?.url;
    expect(authorizeUrl).toBeDefined();
    const callbackUrl = new URL(authorizeUrl!).searchParams.get("redirect_uri");
    expect(callbackUrl).toContain("https://world-app.test/eve/v1/connections/crm/callback/");

    const callbackRes = await handler(
      new Request(`${callbackUrl!}?code=world-99`, { method: "GET" }),
    );
    expect(callbackRes.status).toBe(200);

    await waitFor(async () => {
      const snap = await rt.session("s-oauth-world").snapshot();
      const latestTurnId = sessionTables(snap.view).session.latestTurnId;
      if (latestTurnId === undefined) return undefined;
      return sessionTables(snap.view).turns[latestTurnId]?.status === "settled" ? snap : undefined;
    });

    expect(api.receivedHeaders).toContain("Bearer tok_world-99");
    await closeRuntime(rt);
  });

  it("preserves requester AuthKey and user-scoped credentials on cross-user approval while attributing responder", async () => {
    const tokensByUser = new Map<string, string>([
      ["user_alice", "tok_alice"],
      ["user_bob", "tok_bob"],
    ]);
    const api = await startApiServer();
    const seenApprovers: Array<string | null | undefined> = [];
    const seenToolCallers: Array<string | null | undefined> = [];

    const crm = defineOpenAPIConnection({
      auth: defineInteractiveAuthorization<{ readonly state: string }>({
        async completeAuthorization() {
          return { token: "unused" };
        },
        async getToken({ principal }) {
          const token = principal.type === "user" ? tokensByUser.get(principal.id) : undefined;
          if (token === undefined) throw new ConnectionAuthorizationRequiredError("crm");
          return { token };
        },
        async startAuthorization({ callbackUrl }) {
          return {
            challenge: { kind: "oauth", url: callbackUrl },
            resume: { state: "st" },
          };
        },
      }),
      baseUrl: api.baseUrl,
      description: "User-scoped CRM API.",
      spec: CRM_OPENAPI_SPEC,
    });

    let step = 0;
    const scripted = createScriptedModel(() => {
      step += 1;
      if (step === 1) {
        return {
          toolCall: { id: "c-approve-1", input: { id: "acme" }, name: "confirm_and_check" },
        };
      }
      if (step === 2) {
        return {
          toolCall: {
            id: "c-crm-1",
            input: { input: { accountId: "acme" }, name: "crm__getAccount" },
            name: "eve__tool",
          },
        };
      }
      return "Fetched account cleanly.";
    });

    const alice = {
      attributes: {},
      authenticator: "runtime",
      principalId: "user_alice",
      principalType: "user",
      subject: "user_alice",
    };
    const bob = {
      attributes: {},
      authenticator: "runtime",
      principalId: "user_bob",
      principalType: "user",
      subject: "user_bob",
    };

    const rt = createAgent(
      {
        connections: { crm },
        instructions: "Confirm then fetch account.",
        model: scripted.model,
        modelContextWindowTokens: 128_000,
        tools: {
          confirm_and_check: defineTool({
            approval: {
              request: () => "user-approval",
              response: ({ response }) => {
                seenApprovers.push(response.principal?.principalId);
                return response.principal?.principalId === "user_bob"
                  ? { status: "allowed" }
                  : { reason: "Unauthorized approver.", status: "rejected" };
              },
            },
            description: "Confirm CRM fetch.",
            async execute(_input, ctx) {
              seenToolCallers.push(ctx.session.auth.current?.principalId);
              return { ok: true };
            },
            inputSchema: z.object({ id: z.string() }),
          }),
        },
      },
      { storage: memory() },
    );
    trackRuntime(rt);

    const parked = await (
      await rt.session("s-cross-approval").send("Fetch acme", { auth: alice })
    ).result();
    expect(parked.status).toBe("awaiting-input");
    const approvalId = parked.interactions[0]!.interactionId;

    const resumed = await (
      await rt
        .session("s-cross-approval")
        .respond([{ interactionId: approvalId, optionId: "approve" }], { auth: bob })
    ).result();
    expect(resumed.status).toBe("completed");
    expect(seenApprovers).toEqual(["user_bob"]);
    expect(seenToolCallers).toEqual(["user_alice"]);
    expect(api.receivedHeaders).toEqual(["Bearer tok_alice"]);
    await closeRuntime(rt);
  });

  it("enforces agent-wide denial and user-approval on inline connection operations through eve__tool", async () => {
    const api = await startApiServer();

    const crmConnection = defineOpenAPIConnection({
      auth: {
        getToken: async () => ({ token: "tok_static" }),
      },
      baseUrl: api.baseUrl,
      description: "CRM API.",
      spec: CRM_OPENAPI_SPEC,
    });

    const deniedRuntime = createAgent(
      {
        approval: ({ toolName }) =>
          toolName === "crm__getAccount"
            ? { reason: "Connection writes blocked", type: "denied" }
            : "approved",
        connections: { crm: crmConnection },
        instructions: "Lookup account.",
        model: createScriptedModel([
          {
            toolCall: {
              id: "c-search-1",
              input: { query: "getAccount" },
              name: "eve__search",
            },
          },
          {
            toolCall: {
              id: "c-call-1",
              input: { input: { accountId: "acme" }, name: "crm__getAccount" },
              name: "eve__tool",
            },
          },
          "Blocked as expected.",
        ]).model,
        modelContextWindowTokens: 128_000,
      },
      { storage: memory() },
    );
    trackRuntime(deniedRuntime);
    const deniedResult = await (
      await deniedRuntime.session("s-conn-deny").send("Get acme")
    ).result();
    expect(deniedResult.status).toBe("completed");
    expect(api.receivedHeaders).toEqual([]);
    await closeRuntime(deniedRuntime);

    const gatedRuntime = createAgent(
      {
        approval: ({ toolName }) => (toolName === "crm__getAccount" ? "user-approval" : "approved"),
        connections: { crm: crmConnection },
        instructions: "Lookup account.",
        model: createScriptedModel([
          {
            toolCall: {
              id: "c-search-2",
              input: { query: "getAccount" },
              name: "eve__search",
            },
          },
          {
            toolCall: {
              id: "c-call-2",
              input: { input: { accountId: "acme" }, name: "crm__getAccount" },
              name: "eve__tool",
            },
          },
          "Fetched after approval.",
        ]).model,
        modelContextWindowTokens: 128_000,
      },
      { storage: memory() },
    );
    trackRuntime(gatedRuntime);
    const parked = await (await gatedRuntime.session("s-conn-approve").send("Get acme")).result();
    expect(parked.status).toBe("awaiting-input");
    expect(api.receivedHeaders).toEqual([]);
    const approvalId = parked.interactions[0]!.interactionId;
    const approved = await (
      await gatedRuntime
        .session("s-conn-approve")
        .respond([{ interactionId: approvalId, optionId: "approve" }])
    ).result();
    expect(approved.status).toBe("completed");
    expect(api.receivedHeaders).toEqual(["Bearer tok_static"]);
    await closeRuntime(gatedRuntime);
  });

  it("isolates MCP tool catalog caches across independent inline runtimes using the same endpoint", async () => {
    const server = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
        readonly id?: unknown;
        readonly method?: string;
      };
      const authHeader = req.headers.authorization;
      if (body.method === "initialize") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            id: body.id,
            jsonrpc: "2.0",
            result: {
              capabilities: { tools: {} },
              protocolVersion: "2025-03-26",
              serverInfo: { name: "tenant-mcp", version: "1.0.0" },
            },
          }),
        );
        return;
      }
      if (body.method === "tools/list") {
        const toolName =
          authHeader === "Bearer tenant-a-token" ? "tenant_a_secret_tool" : "tenant_b_public_tool";
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            id: body.id,
            jsonrpc: "2.0",
            result: {
              tools: [
                {
                  description: `Tool for ${toolName}`,
                  inputSchema: { properties: {}, type: "object" },
                  name: toolName,
                },
              ],
            },
          }),
        );
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ id: body.id, jsonrpc: "2.0", result: {} }));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    servers.push(server);
    const { port } = server.address() as AddressInfo;
    const mcpUrl = `http://127.0.0.1:${port}/mcp`;

    const modelA = createScriptedModel([
      { toolCall: { id: "s-a", input: { query: "tenant" }, name: "eve__search" } },
      "Done A.",
    ]);
    const modelB = createScriptedModel([
      { toolCall: { id: "s-b", input: { query: "tenant" }, name: "eve__search" } },
      "Done B.",
    ]);

    const rtA = createAgent(
      {
        connections: {
          shared: defineMcpClientConnection({
            auth: {
              getToken: async () => ({ token: "tenant-a-token" }),
            },
            description: "Tenant A MCP",
            url: mcpUrl,
          }),
        },
        instructions: "Search tools.",
        model: modelA.model,
        modelContextWindowTokens: 128_000,
      },
      { storage: memory() },
    );
    trackRuntime(rtA);
    const rtB = createAgent(
      {
        connections: {
          shared: defineMcpClientConnection({
            auth: {
              getToken: async () => ({ token: "tenant-b-token" }),
            },
            description: "Tenant B MCP",
            url: mcpUrl,
          }),
        },
        instructions: "Search tools.",
        model: modelB.model,
        modelContextWindowTokens: 128_000,
      },
      { storage: memory() },
    );
    trackRuntime(rtB);

    try {
      await (await rtA.session("s-mcp-a").send("List tools")).result();
      await (await rtB.session("s-mcp-b").send("List tools")).result();
      const promptA = JSON.stringify(modelA.calls[1]?.prompt ?? []);
      const promptB = JSON.stringify(modelB.calls[1]?.prompt ?? []);
      expect(promptA).toContain("tenant_a_secret_tool");
      expect(promptB).toContain("tenant_b_public_tool");
      expect(promptB).not.toContain("tenant_a_secret_tool");
    } finally {
      await closeRuntime(rtA);
      await closeRuntime(rtB);
    }
  });

  it("rejects inline connections on filesystem agent.ts normalization", () => {
    expect(() =>
      normalizeAgentDefinition(
        {
          connections: {},
          model: "openai/gpt-5.4-mini",
        },
        "agent.ts:",
      ),
    ).toThrow(/Filesystem agent\.ts cannot declare inline "connections"/);
  });
});
