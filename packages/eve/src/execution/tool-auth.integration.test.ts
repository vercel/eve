// @linux-only: tool authorization logic
import { describe, expect, it } from "vitest";

import { buildApprovalResponseAuth, createToolExecuteWithAuth } from "#execution/tool-auth.js";
import {
  evictScopedToken,
  handleAuthorizationError,
  resolveScopedToken,
} from "#connections/runtime/scoped-authorization.js";
import { loadContext } from "#context/container.js";
import { AuthKey, SessionIdKey } from "#context/keys.js";
import { PendingAuthorizationResultKey, isAuthorizationSignal } from "#harness/authorization.js";
import { CallbackBaseUrlKey } from "#execution/hitl/authorization-attempts.js";
import { isConnectionAuthorizationFailedError } from "#connections/errors.js";
import { createTestRuntime } from "#testing/app-harness.js";
import type { ToolContext } from "#tools/definition.js";
import type {
  AuthorizationDefinition,
  ConnectionPrincipal,
  TokenResult,
} from "#shared/connection-types.js";
import type { ResolvedToolDefinition } from "#runtime/types.js";

const REQUIRED_ERROR = "ConnectionAuthorizationRequiredError";

function requiredError(): Error {
  const err = new Error("auth required");
  err.name = REQUIRED_ERROR;
  return err;
}

function seedUserPrincipal(): void {
  const ctx = loadContext();
  ctx.set(SessionIdKey, "session_auth");
  ctx.set(AuthKey, {
    attributes: {},
    authenticator: "test-idp",
    issuer: "test-idp",
    principalId: "user-1",
    principalType: "user",
  });
}

const TEST_USER_PRINCIPAL = {
  id: "user-1",
  issuer: "test-idp",
  type: "user",
} as const;

function authoredTool(input: {
  readonly name: string;
  readonly execute: (toolInput: unknown, ctx: ToolContext) => unknown;
}): ResolvedToolDefinition {
  const logicalPath = `tools/${input.name}.ts`;
  return {
    description: `${input.name} auth tool.`,
    execute: (toolInput, runtimeContext) =>
      input.execute(toolInput, expectToolContext(runtimeContext)),
    inputSchema: null,
    logicalPath,
    name: input.name,
    owner: { kind: "application" },
    sourceId: logicalPath,
    sourceKind: "module",
  };
}

function expectToolContext(value: unknown): ToolContext {
  if (typeof value !== "object" || value === null || !("getToken" in value)) {
    throw new Error("Expected the authored tool context.");
  }
  return value as ToolContext;
}

describe("approval response authorization", () => {
  it("keeps distinct connector tokens separate within one response policy", async () => {
    const github: AuthorizationDefinition = {
      principalType: "user",
      vercelConnect: { connector: "github/approver" },
      async getToken(): Promise<TokenResult> {
        return { token: "github-token" };
      },
    };
    const linear: AuthorizationDefinition = {
      principalType: "user",
      vercelConnect: { connector: "linear/approver" },
      async getToken(): Promise<TokenResult> {
        return { token: "linear-token" };
      },
    };
    const runtime = await createTestRuntime({ tools: [] });

    const tokens = await runtime.runAsSession(undefined, async () => {
      const auth = buildApprovalResponseAuth({
        responder: {
          attributes: {},
          authenticator: "test-idp",
          principalId: "bound-U1",
          principalType: "user",
        },
        scope: "candidate-1",
      });
      return {
        github: (await auth.getToken(github)).token,
        linear: (await auth.getToken(linear)).token,
      };
    });

    expect(tokens).toEqual({ github: "github-token", linear: "linear-token" });
  });

  it("resolves user tokens for the explicitly bound responder instead of ambient auth", async () => {
    let resolvedPrincipal: ConnectionPrincipal | undefined;
    const provider: AuthorizationDefinition = {
      principalType: "user",
      async getToken({ principal }): Promise<TokenResult> {
        resolvedPrincipal = principal;
        return { token: "bound-responder-token" };
      },
    };
    const runtime = await createTestRuntime({ tools: [] });

    await runtime.runAsSession(undefined, async () => {
      loadContext().set(AuthKey, {
        attributes: {},
        authenticator: "test-idp",
        principalId: "ambient-U2",
        principalType: "user",
      });
      return await buildApprovalResponseAuth({
        responder: {
          attributes: { role: ["approver"] },
          authenticator: "test-idp",
          issuer: "test-idp",
          principalId: "bound-U1",
          principalType: "user",
          subject: "bound-subject-U1",
        },
        scope: "candidate-1",
      }).getToken(provider);
    });

    expect(resolvedPrincipal).toMatchObject({
      attributes: { role: ["approver"] },
      id: "bound-U1",
      issuer: "test-idp",
      type: "user",
    });
  });

  it("binds a responder's sign-in attempt to the responder instead of ambient auth", async () => {
    const provider: AuthorizationDefinition = {
      principalType: "user",
      async getToken(): Promise<TokenResult> {
        throw requiredError();
      },
      async startAuthorization() {
        return { challenge: { url: "https://idp.example/auth" } };
      },
      async completeAuthorization(): Promise<TokenResult> {
        return { token: "after-signin" };
      },
    };
    const runtime = await createTestRuntime({ tools: [] });

    const signal = await runtime.runAsSession({ sessionId: "session_responder_auth" }, async () => {
      seedUserPrincipal();
      loadContext().set(CallbackBaseUrlKey, "https://app.example");
      try {
        await buildApprovalResponseAuth({
          responder: {
            attributes: {},
            authenticator: "test-idp",
            principalId: "bound-U1",
            principalType: "user",
          },
          scope: "candidate-1",
        }).getToken(provider);
      } catch (error) {
        return await handleAuthorizationError(error);
      }
      throw new Error("expected authorization to be required");
    });

    if (!isAuthorizationSignal(signal)) throw new Error("expected signal");
    expect(signal.challenges[0]?.principalId).toBe("bound-U1");
  });
});

describe("tool-hosted authorization", () => {
  it("resolves and caches the bearer through ctx.getToken(provider)", async () => {
    let calls = 0;
    const auth: AuthorizationDefinition = {
      principalType: "app",
      async getToken(): Promise<TokenResult> {
        calls += 1;
        return { token: `tok-${calls}` };
      },
    };
    const tool = authoredTool({
      name: "list_groups",
      async execute(_input, ctx) {
        const first = await ctx.getToken(auth);
        const second = await ctx.getToken(auth);
        return { first: first.token, second: second.token };
      },
    });
    const runtime = await createTestRuntime({ tools: [tool] });

    const result = await runtime.runAsSession(undefined, async () => runtime.executeTool(tool, {}));

    expect(result).toEqual({ first: "tok-1", second: "tok-1" });
    expect(calls).toBe(1);
  });

  it("exposes the tool call metadata on the authored context", async () => {
    const tool = authoredTool({
      name: "observe_call_metadata",
      execute(_input, ctx) {
        return { callId: ctx.callId, toolName: ctx.toolName };
      },
    });
    const runtime = await createTestRuntime({ tools: [tool] });

    const result = await runtime.runAsSession(undefined, async () => runtime.executeTool(tool, {}));

    expect(result).toEqual({ callId: "call_test", toolName: "observe_call_metadata" });
  });

  it("resolves and caches an inline provider on a plain tool", async () => {
    let calls = 0;
    const inlineAuth = {
      principalType: "app" as const,
      async getToken(): Promise<TokenResult> {
        calls += 1;
        return { token: `inline-${calls}` };
      },
    };
    const tool = authoredTool({
      name: "sync_ticket",
      async execute(_input, ctx) {
        const first = await ctx.getToken(inlineAuth);
        const second = await ctx.getToken(inlineAuth);
        return { first: first.token, second: second.token };
      },
    });
    const runtime = await createTestRuntime({ tools: [tool] });

    const result = await runtime.runAsSession(undefined, async () => runtime.executeTool(tool, {}));

    expect(result).toEqual({ first: "inline-1", second: "inline-1" });
    expect(calls).toBe(1);
  });

  it("keeps explicit auth keys separate for anonymous inline providers", async () => {
    const githubAuth: AuthorizationDefinition = {
      principalType: "app",
      async getToken(): Promise<TokenResult> {
        return { token: "github-token" };
      },
    };
    const linearAuth: AuthorizationDefinition = {
      principalType: "app",
      async getToken(): Promise<TokenResult> {
        return { token: "linear-token" };
      },
    };
    const tool = authoredTool({
      name: "sync_ticket",
      async execute(_input, ctx) {
        const github = await ctx.getToken(githubAuth, { authKey: "github" });
        const linear = await ctx.getToken(linearAuth, { authKey: "linear" });
        return { github: github.token, linear: linear.token };
      },
    });
    const runtime = await createTestRuntime({ tools: [tool] });

    const result = await runtime.runAsSession(undefined, async () => runtime.executeTool(tool, {}));

    expect(result).toEqual({ github: "github-token", linear: "linear-token" });
  });

  it("rejects multiple anonymous inline providers without explicit auth keys", async () => {
    const githubAuth: AuthorizationDefinition = {
      principalType: "app",
      async getToken(): Promise<TokenResult> {
        return { token: "github-token" };
      },
    };
    const linearAuth: AuthorizationDefinition = {
      principalType: "app",
      async getToken(): Promise<TokenResult> {
        return { token: "linear-token" };
      },
    };
    const tool = authoredTool({
      name: "sync_ticket",
      async execute(_input, ctx) {
        await ctx.getToken(githubAuth);
        await ctx.getToken(linearAuth);
      },
    });
    const runtime = await createTestRuntime({ tools: [tool] });

    await expect(
      runtime.runAsSession(undefined, async () => runtime.executeTool(tool, {})),
    ).rejects.toThrow(/explicit auth keys/);
  });

  it("rejects no-provider token access at runtime", async () => {
    const tool = authoredTool({
      name: "plain_tool",
      async execute(_input, ctx) {
        return await (ctx.getToken as () => Promise<TokenResult>)();
      },
    });
    const runtime = await createTestRuntime({ tools: [tool] });

    await expect(
      runtime.runAsSession(undefined, async () => runtime.executeTool(tool, {})),
    ).rejects.toThrow(/Pass an auth provider/);
  });

  it("parks the turn with a challenge for an inline provider", async () => {
    const inlineAuth: AuthorizationDefinition = {
      principalType: "user",
      vercelConnect: { connector: "oauth/linear" },
      async getToken(): Promise<TokenResult> {
        throw requiredError();
      },
      async startAuthorization() {
        return { challenge: { url: "https://idp.example/auth" }, resume: { nonce: "n1" } };
      },
      async completeAuthorization(): Promise<TokenResult> {
        return { token: "after-signin" };
      },
    };
    const tool = authoredTool({
      name: "sync_ticket",
      async execute(_input, ctx) {
        return await ctx.getToken(inlineAuth, { displayName: "Linear" });
      },
    });
    const runtime = await createTestRuntime({ tools: [tool] });

    const result = await runtime.runAsSession(
      { sessionId: "session_inline_auth_park" },
      async () => {
        seedUserPrincipal();
        loadContext().set(CallbackBaseUrlKey, "https://app.example");
        return runtime.executeTool(tool, {});
      },
    );

    expect(isAuthorizationSignal(result)).toBe(true);
    if (!isAuthorizationSignal(result)) throw new Error("expected signal");
    expect(result.challenges).toHaveLength(1);
    expect(result.challenges[0]).toMatchObject({
      name: "sync_ticket__oauth_linear",
      challenge: { displayName: "Linear", url: "https://idp.example/auth" },
    });
  });

  it("keeps inline Connect tokens for different resource servers apart", async () => {
    const requestedUrls: string[] = [];
    const inlineAuth: AuthorizationDefinition = {
      principalType: "user",
      vercelConnect: { connector: "oauth/mcp" },
      async getToken({ connection }): Promise<TokenResult> {
        requestedUrls.push(connection.url);
        return { token: `token-for:${connection.url}` };
      },
    };
    const tool = authoredTool({
      name: "call_two_servers",
      async execute(_input, ctx) {
        const first = await ctx.getToken(inlineAuth, {
          connection: { url: "https://alice.example/mcp" },
        });
        const second = await ctx.getToken(inlineAuth, {
          connection: { url: "https://bob.example/mcp" },
        });
        return { first: first.token, second: second.token };
      },
    });
    const runtime = await createTestRuntime({ tools: [tool] });

    const result = await runtime.runAsSession(
      { sessionId: "session_inline_resources" },
      async () => {
        seedUserPrincipal();
        return runtime.executeTool(tool, {});
      },
    );

    expect(result).toEqual({
      first: "token-for:https://alice.example/mcp",
      second: "token-for:https://bob.example/mcp",
    });
    expect(requestedUrls).toEqual(["https://alice.example/mcp", "https://bob.example/mcp"]);
  });

  it("keeps tokens apart for two Connect providers that share a connector", async () => {
    const connectFor = (resource: string): AuthorizationDefinition => ({
      principalType: "user",
      vercelConnect: { connector: "oauth/mcp" },
      async getToken(): Promise<TokenResult> {
        return { token: `token-for:${resource}` };
      },
    });
    const tool = authoredTool({
      name: "call_two_resources",
      async execute(_input, ctx) {
        const first = await ctx.getToken(connectFor("https://alice.example"));
        const second = await ctx.getToken(connectFor("https://bob.example"));
        return { first: first.token, second: second.token };
      },
    });
    const runtime = await createTestRuntime({ tools: [tool] });

    const result = await runtime.runAsSession({ sessionId: "session_two_connect" }, async () => {
      seedUserPrincipal();
      return runtime.executeTool(tool, {});
    });

    expect(result).toEqual({
      first: "token-for:https://alice.example",
      second: "token-for:https://bob.example",
    });
  });

  it("resumes one resource server's sign-in after reading another server's token", async () => {
    const challenges: { name: string; instanceId?: string }[] = [];
    const inlineAuth: AuthorizationDefinition = {
      principalType: "user",
      vercelConnect: { connector: "oauth/mcp" },
      async getToken({ connection }): Promise<TokenResult> {
        if (connection.url === "https://alice.example/mcp") return { token: "alice-token" };
        throw requiredError();
      },
      async startAuthorization() {
        return { challenge: { url: "https://idp.example/auth" }, resume: {} };
      },
      async completeAuthorization({ connection }): Promise<TokenResult> {
        return { token: `minted-for:${connection.url}` };
      },
    };
    const tool = authoredTool({
      name: "call_two_servers",
      async execute(_input, ctx) {
        const first = await ctx.getToken(inlineAuth, {
          connection: { url: "https://alice.example/mcp" },
        });
        const second = await ctx.getToken(inlineAuth, {
          connection: { url: "https://bob.example/mcp" },
        });
        return { first: first.token, second: second.token };
      },
    });
    const runtime = await createTestRuntime({ tools: [tool] });

    const parked = await runtime.runAsSession({ sessionId: "session_inline_resume" }, async () => {
      seedUserPrincipal();
      loadContext().set(CallbackBaseUrlKey, "https://app.example");
      return runtime.executeTool(tool, {});
    });
    if (!isAuthorizationSignal(parked)) throw new Error("expected signal");
    for (const challenge of parked.challenges) {
      challenges.push({ instanceId: challenge.instanceId, name: challenge.name });
    }
    expect(challenges).toHaveLength(1);

    const resumed = await runtime.runAsSession({ sessionId: "session_inline_resume" }, async () => {
      seedUserPrincipal();
      loadContext().set(CallbackBaseUrlKey, "https://app.example");
      loadContext().set(PendingAuthorizationResultKey, [
        {
          attemptId: "attempt-bob",
          callback: { method: "GET", params: { code: "abc" } },
          hookUrl: "https://app.example/callback",
          instanceId: challenges[0]!.instanceId,
          name: challenges[0]!.name,
          principal: TEST_USER_PRINCIPAL,
        },
      ]);
      return runtime.executeTool(tool, {});
    });

    expect(resumed).toEqual({
      first: "alice-token",
      second: "minted-for:https://bob.example/mcp",
    });
  });

  it("uses a localhost callback URL for a Vercel Connect inline provider", async () => {
    let receivedCallbackUrl: string | undefined;
    const inlineAuth: AuthorizationDefinition = {
      principalType: "user",
      vercelConnect: { connector: "mcp.notion.com/notion" },
      async getToken(): Promise<TokenResult> {
        throw requiredError();
      },
      async startAuthorization({ callbackUrl }) {
        receivedCallbackUrl = callbackUrl;
        return { challenge: { url: "https://idp.example/auth" } };
      },
      async completeAuthorization(): Promise<TokenResult> {
        return { token: "after-signin" };
      },
    };
    const tool = authoredTool({
      name: "search_notion",
      async execute(_input, ctx) {
        return await ctx.getToken(inlineAuth);
      },
    });
    const runtime = await createTestRuntime({ tools: [tool] });

    const result = await runtime.runAsSession(
      { sessionId: "session_connect_callback" },
      async () => {
        seedUserPrincipal();
        loadContext().set(CallbackBaseUrlKey, "http://[::1]:2000");
        return runtime.executeTool(tool, {});
      },
    );

    expect(isAuthorizationSignal(result)).toBe(true);
    if (!isAuthorizationSignal(result)) throw new Error("expected signal");
    expect(receivedCallbackUrl).toBe(
      `http://localhost:2000/eve/v1/connections/search_notion__mcp.notion.com_notion/callback/${result.challenges[0]?.attemptId}/eve%3Ainbox%3Av1%3Aeve%3Asession%3Asession_auth%3Ainbox`,
    );
    expect(result.challenges[0]?.hookUrl).toBe(receivedCallbackUrl);
  });

  it("parks the turn with a challenge when getToken throws Required", async () => {
    const auth: AuthorizationDefinition = {
      principalType: "user",
      async getToken(): Promise<TokenResult> {
        throw requiredError();
      },
      async startAuthorization() {
        return { challenge: { url: "https://idp.example/auth" }, state: { nonce: "n1" } };
      },
      async completeAuthorization(): Promise<TokenResult> {
        return { token: "after-signin" };
      },
    };
    const tool = authoredTool({
      name: "list_groups",
      async execute(_input, ctx) {
        return await ctx.getToken(auth);
      },
    });
    const runtime = await createTestRuntime({ tools: [tool] });

    const result = await runtime.runAsSession({ sessionId: "session_auth_park" }, async () => {
      seedUserPrincipal();
      loadContext().set(CallbackBaseUrlKey, "https://app.example");
      return runtime.executeTool(tool, {});
    });

    expect(isAuthorizationSignal(result)).toBe(true);
    if (!isAuthorizationSignal(result)) throw new Error("expected signal");
    expect(result.challenges).toHaveLength(1);
    expect(result.challenges[0]).toMatchObject({
      name: "list_groups__inline_auth",
      challenge: { url: "https://idp.example/auth" },
    });
  });

  it("stamps the provider displayName onto the challenge, winning over the strategy's", async () => {
    const auth: AuthorizationDefinition = {
      displayName: "Salesforce",
      principalType: "user",
      async getToken(): Promise<TokenResult> {
        throw requiredError();
      },
      async startAuthorization() {
        return {
          challenge: { displayName: "Strategy Default", url: "https://idp.example/auth" },
        };
      },
      async completeAuthorization(): Promise<TokenResult> {
        return { token: "after-signin" };
      },
    };
    const tool = authoredTool({
      name: "sfdc_lookup",
      async execute(_input, ctx) {
        return await ctx.getToken(auth);
      },
    });
    const runtime = await createTestRuntime({ tools: [tool] });

    const result = await runtime.runAsSession({ sessionId: "session_display_name" }, async () => {
      seedUserPrincipal();
      loadContext().set(CallbackBaseUrlKey, "https://app.example");
      return runtime.executeTool(tool, {});
    });

    expect(isAuthorizationSignal(result)).toBe(true);
    if (!isAuthorizationSignal(result)) throw new Error("expected signal");
    expect(result.challenges[0]).toMatchObject({
      name: "sfdc_lookup__inline_auth",
      challenge: { displayName: "Salesforce", url: "https://idp.example/auth" },
    });
  });

  it("keeps the strategy-stamped displayName when the definition has none", async () => {
    const auth: AuthorizationDefinition = {
      principalType: "user",
      async getToken(): Promise<TokenResult> {
        throw requiredError();
      },
      async startAuthorization() {
        return { challenge: { displayName: "Salesforce", url: "https://idp.example/auth" } };
      },
      async completeAuthorization(): Promise<TokenResult> {
        return { token: "after-signin" };
      },
    };
    const tool = authoredTool({
      name: "sfdc_lookup",
      async execute(_input, ctx) {
        return await ctx.getToken(auth);
      },
    });
    const runtime = await createTestRuntime({ tools: [tool] });

    const result = await runtime.runAsSession(
      { sessionId: "session_display_name_strategy" },
      async () => {
        seedUserPrincipal();
        loadContext().set(CallbackBaseUrlKey, "https://app.example");
        return runtime.executeTool(tool, {});
      },
    );

    expect(isAuthorizationSignal(result)).toBe(true);
    if (!isAuthorizationSignal(result)) throw new Error("expected signal");
    expect(result.challenges[0]?.challenge).toMatchObject({ displayName: "Salesforce" });
  });

  it("parks the turn when the tool calls ctx.requireAuth(provider)", async () => {
    const auth: AuthorizationDefinition = {
      principalType: "user",
      async getToken(): Promise<TokenResult> {
        return { token: "unused" };
      },
      async startAuthorization() {
        return { challenge: { url: "https://idp.example/auth" }, state: {} };
      },
      async completeAuthorization(): Promise<TokenResult> {
        return { token: "after-signin" };
      },
    };
    const tool = authoredTool({
      name: "gated_tool",
      execute(_input, ctx) {
        ctx.requireAuth(auth);
      },
    });
    const runtime = await createTestRuntime({ tools: [tool] });

    const result = await runtime.runAsSession({ sessionId: "session_require_auth" }, async () => {
      seedUserPrincipal();
      loadContext().set(CallbackBaseUrlKey, "https://app.example");
      return runtime.executeTool(tool, {});
    });

    expect(isAuthorizationSignal(result)).toBe(true);
  });

  it("completes the callback on resume and serves the minted token", async () => {
    let completeCalls = 0;
    const auth: AuthorizationDefinition = {
      principalType: "user",
      async getToken(): Promise<TokenResult> {
        throw requiredError();
      },
      async startAuthorization() {
        return { challenge: { url: "https://idp.example/auth" }, state: {} };
      },
      async completeAuthorization(): Promise<TokenResult> {
        completeCalls += 1;
        return { token: "minted" };
      },
    };
    const tool = authoredTool({
      name: "list_groups",
      async execute(_input, ctx) {
        return await ctx.getToken(auth);
      },
    });
    const runtime = await createTestRuntime({ tools: [tool] });

    const result = await runtime.runAsSession({ sessionId: "session_resume" }, async () => {
      seedUserPrincipal();
      loadContext().set(CallbackBaseUrlKey, "https://app.example");
      loadContext().set(PendingAuthorizationResultKey, [
        {
          attemptId: "attempt-list-groups",
          name: "list_groups__inline_auth",
          hookUrl: "https://app.example/callback",
          principal: TEST_USER_PRINCIPAL,
          callback: {
            params: { code: "abc" },
            method: "GET",
          },
        },
      ]);
      return runtime.executeTool(tool, {});
    });

    expect(completeCalls).toBe(1);
    expect(result).toEqual({ token: "minted" });
  });

  it("completes an inline provider callback on resume and serves the minted token", async () => {
    let completeCalls = 0;
    const inlineAuth: AuthorizationDefinition = {
      principalType: "user",
      vercelConnect: { connector: "oauth/linear" },
      async getToken(): Promise<TokenResult> {
        throw requiredError();
      },
      async startAuthorization() {
        return { challenge: { url: "https://idp.example/auth" }, resume: {} };
      },
      async completeAuthorization(): Promise<TokenResult> {
        completeCalls += 1;
        return { token: "inline-minted" };
      },
    };
    const tool = authoredTool({
      name: "sync_ticket",
      async execute(_input, ctx) {
        return await ctx.getToken(inlineAuth);
      },
    });
    const runtime = await createTestRuntime({ tools: [tool] });

    const result = await runtime.runAsSession({ sessionId: "session_inline_resume" }, async () => {
      seedUserPrincipal();
      loadContext().set(CallbackBaseUrlKey, "https://app.example");
      loadContext().set(PendingAuthorizationResultKey, [
        {
          attemptId: "attempt-sync-ticket",
          name: "sync_ticket__oauth_linear",
          hookUrl: "https://app.example/callback",
          principal: TEST_USER_PRINCIPAL,
          callback: {
            params: { code: "abc" },
            method: "GET",
          },
        },
      ]);
      return runtime.executeTool(tool, {});
    });

    expect(completeCalls).toBe(1);
    expect(result).toEqual({ token: "inline-minted" });
  });

  it("maps inline ctx.requireAuth(auth) to eviction and a fresh challenge", async () => {
    const evicted: ConnectionPrincipal[] = [];
    const inlineAuth: AuthorizationDefinition = {
      principalType: "user",
      vercelConnect: { connector: "oauth/github" },
      async getToken(): Promise<TokenResult> {
        return { token: "stale" };
      },
      evict({ principal }) {
        evicted.push(principal);
      },
      async startAuthorization() {
        return { challenge: { url: "https://idp.example/auth" }, resume: {} };
      },
      async completeAuthorization(): Promise<TokenResult> {
        return { token: "fresh" };
      },
    };
    const tool = authoredTool({
      name: "sync_ticket",
      async execute(_input, ctx) {
        await ctx.getToken(inlineAuth);
        ctx.requireAuth(inlineAuth);
      },
    });
    const runtime = await createTestRuntime({ tools: [tool] });

    const result = await runtime.runAsSession({ sessionId: "session_inline_require" }, async () => {
      seedUserPrincipal();
      loadContext().set(CallbackBaseUrlKey, "https://app.example");
      return runtime.executeTool(tool, {});
    });

    expect(evicted).toHaveLength(1);
    expect(evicted[0]).toMatchObject({ type: "user" });
    expect(isAuthorizationSignal(result)).toBe(true);
    if (!isAuthorizationSignal(result)) throw new Error("expected signal");
    expect(result.challenges[0]).toMatchObject({
      name: "sync_ticket__oauth_github",
      challenge: { url: "https://idp.example/auth" },
    });
  });

  it("fails terminally when the token is rejected immediately after sign-in", async () => {
    const auth: AuthorizationDefinition = {
      principalType: "user",
      async getToken(): Promise<TokenResult> {
        return { token: "rejected" };
      },
      async startAuthorization() {
        return { challenge: { url: "https://idp.example/auth" }, state: {} };
      },
      async completeAuthorization(): Promise<TokenResult> {
        return { token: "rejected" };
      },
    };
    const tool = authoredTool({
      name: "list_groups",
      async execute(_input, ctx) {
        await ctx.getToken(auth);
        ctx.requireAuth(auth);
      },
    });
    const runtime = await createTestRuntime({ tools: [tool] });

    const error = await runtime
      .runAsSession({ sessionId: "session_loop_guard" }, async () => {
        seedUserPrincipal();
        loadContext().set(CallbackBaseUrlKey, "https://app.example");
        loadContext().set(PendingAuthorizationResultKey, [
          {
            attemptId: "attempt-list-groups",
            name: "list_groups__inline_auth",
            hookUrl: "https://app.example/callback",
            principal: TEST_USER_PRINCIPAL,
            callback: {
              params: { code: "abc" },
              method: "GET",
            },
          },
        ]);
        return runtime.executeTool(tool, {});
      })
      .then(
        () => null,
        (err: unknown) => err,
      );

    expect(isConnectionAuthorizationFailedError(error)).toBe(true);
  });

  it("fails terminally when an inline provider token is rejected immediately after sign-in", async () => {
    const inlineAuth: AuthorizationDefinition = {
      principalType: "user",
      vercelConnect: { connector: "oauth/github" },
      async getToken(): Promise<TokenResult> {
        return { token: "rejected" };
      },
      async startAuthorization() {
        return { challenge: { url: "https://idp.example/auth" }, resume: {} };
      },
      async completeAuthorization(): Promise<TokenResult> {
        return { token: "rejected" };
      },
    };
    const tool = authoredTool({
      name: "sync_ticket",
      async execute(_input, ctx) {
        await ctx.getToken(inlineAuth);
        ctx.requireAuth(inlineAuth);
      },
    });
    const runtime = await createTestRuntime({ tools: [tool] });

    const error = await runtime
      .runAsSession({ sessionId: "session_inline_loop_guard" }, async () => {
        seedUserPrincipal();
        loadContext().set(CallbackBaseUrlKey, "https://app.example");
        loadContext().set(PendingAuthorizationResultKey, [
          {
            attemptId: "attempt-sync-ticket",
            name: "sync_ticket__oauth_github",
            hookUrl: "https://app.example/callback",
            principal: TEST_USER_PRINCIPAL,
            callback: {
              params: { code: "abc" },
              method: "GET",
            },
          },
        ]);
        return runtime.executeTool(tool, {});
      })
      .then(
        () => null,
        (err: unknown) => err,
      );

    expect(isConnectionAuthorizationFailedError(error)).toBe(true);
  });

  it("evictScopedToken drops the cached bearer so the next resolve re-fetches", async () => {
    let calls = 0;
    const auth: AuthorizationDefinition = {
      principalType: "user",
      async getToken(): Promise<TokenResult> {
        calls += 1;
        return { token: `tok-${calls}` };
      },
    };
    const scoped = { authorization: auth, connection: { url: "" }, scope: "list_groups" };
    const runtime = await createTestRuntime({ tools: [] });

    const tokens = await runtime.runAsSession({ sessionId: "session_evict" }, async () => {
      seedUserPrincipal();
      const first = await resolveScopedToken(scoped);
      await evictScopedToken(scoped);
      const second = await resolveScopedToken(scoped);
      const third = await resolveScopedToken(scoped);
      return { first: first.token, second: second.token, third: third.token };
    });

    expect(tokens).toEqual({ first: "tok-1", second: "tok-2", third: "tok-2" });
    expect(calls).toBe(2);
  });

  it("evictScopedToken cascades to the strategy's own evict() with the resolved principal", async () => {
    const evicted: ConnectionPrincipal[] = [];
    const auth: AuthorizationDefinition = {
      principalType: "user",
      async getToken(): Promise<TokenResult> {
        return { token: "tok" };
      },
      evict({ principal }) {
        evicted.push(principal);
      },
    };
    const scoped = { authorization: auth, connection: { url: "" }, scope: "list_groups" };
    const runtime = await createTestRuntime({ tools: [] });

    await runtime.runAsSession({ sessionId: "session_evict_cascade" }, async () => {
      seedUserPrincipal();
      await resolveScopedToken(scoped);
      await evictScopedToken(scoped);
    });

    expect(evicted).toHaveLength(1);
    expect(evicted[0]).toMatchObject({ type: "user" });
  });

  it("fails classified (not raw Required) for interactive auth when no callback URL can be minted", async () => {
    const auth: AuthorizationDefinition = {
      principalType: "user",
      async getToken(): Promise<TokenResult> {
        throw requiredError();
      },
      async startAuthorization() {
        return { challenge: { url: "https://idp.example/auth" }, state: {} };
      },
      async completeAuthorization(): Promise<TokenResult> {
        return { token: "after-signin" };
      },
    };
    const tool = authoredTool({
      name: "list_groups",
      async execute(_input, ctx) {
        return await ctx.getToken(auth);
      },
    });
    const runtime = await createTestRuntime({ tools: [tool] });

    const err = await runtime
      .runAsSession({ sessionId: "session_no_url" }, async () => {
        seedUserPrincipal();
        return runtime.executeTool(tool, {});
      })
      .catch((e: unknown) => e);

    expect(isConnectionAuthorizationFailedError(err)).toBe(true);
    if (isConnectionAuthorizationFailedError(err)) {
      expect(err.reason).toBe("authorization_callback_unavailable");
      expect(err.retryable).toBe(false);
    }
  });

  it("rethrows raw Required for a non-interactive strategy", async () => {
    const auth: AuthorizationDefinition = {
      principalType: "user",
      async getToken(): Promise<TokenResult> {
        throw requiredError();
      },
    };
    const tool = authoredTool({
      name: "list_keys",
      async execute(_input, ctx) {
        return await ctx.getToken(auth);
      },
    });
    const runtime = await createTestRuntime({ tools: [tool] });

    await expect(
      runtime.runAsSession({ sessionId: "session_noninteractive" }, async () => {
        seedUserPrincipal();
        return runtime.executeTool(tool, {});
      }),
    ).rejects.toThrow("auth required");
  });

  it.each([
    ["the requester approves their own call", "user-1", 1, "token:user-1"],
    ["someone else approves the call", "user-2", 2, "token:user-2"],
  ] as const)(
    "shares an explicit auth key between requester and approver lookups when %s",
    async (_case, approverId, fetches, approverToken) => {
      const fetched: string[] = [];
      const provider: AuthorizationDefinition = {
        principalType: "user",
        async getToken({ principal }) {
          const id = principal.type === "user" ? principal.id : "app";
          fetched.push(id);
          return { token: `token:${id}` };
        },
      };
      const runtime = await createTestRuntime({ tools: [] });
      const execute = createToolExecuteWithAuth({
        scope: "grant-tool",
        execute: async (_input, ctx) => ({
          approver: (await ctx.approval!.responder.getToken(provider, { authKey: "github" })).token,
          requester: (await ctx.getToken(provider, { authKey: "github" })).token,
        }),
      });

      const result = await runtime.runAsSession({ sessionId: "session_shared_key" }, async () => {
        seedUserPrincipal();
        return await execute(
          {},
          {
            messages: [],
            toolCallId: "call_grant",
            approval: {
              responder: {
                attributes: {},
                authenticator: "test-idp",
                issuer: "test-idp",
                principalId: approverId,
                principalType: "user",
              },
            },
          },
        );
      });

      expect(result).toEqual({ approver: approverToken, requester: "token:user-1" });
      expect(fetched).toHaveLength(fetches);
    },
  );

  describe("when the requester approves their own call", () => {
    const selfApproval = {
      responder: {
        attributes: {},
        authenticator: "test-idp",
        issuer: "test-idp",
        principalId: "user-1",
        principalType: "user",
      },
    } as const;
    const tokenProvider = (token: string, fetched: string[]): AuthorizationDefinition => ({
      principalType: "user",
      async getToken() {
        fetched.push(token);
        return { token };
      },
    });
    const run = async (
      read: (
        ctx: ToolContext,
        github: AuthorizationDefinition,
        linear: AuthorizationDefinition,
      ) => Promise<unknown>,
    ) => {
      const fetched: string[] = [];
      const github = tokenProvider("github-secret", fetched);
      const linear = tokenProvider("linear-secret", fetched);
      const runtime = await createTestRuntime({ tools: [] });
      const execute = createToolExecuteWithAuth({
        scope: "grant-tool",
        execute: async (_input, ctx) => await read(ctx, github, linear),
      });
      const outcome = runtime.runAsSession({ sessionId: "session_mixed_providers" }, async () => {
        seedUserPrincipal();
        return await execute(
          {},
          { messages: [], toolCallId: "call_grant", approval: selfApproval },
        );
      });
      return { fetched, outcome };
    };

    it.each([
      [
        "requester first",
        async (ctx: ToolContext, a: AuthorizationDefinition, b: AuthorizationDefinition) => {
          await ctx.getToken(a);
          await ctx.approval!.responder.getToken(b);
        },
      ],
      [
        "approver first",
        async (ctx: ToolContext, a: AuthorizationDefinition, b: AuthorizationDefinition) => {
          await ctx.approval!.responder.getToken(a);
          await ctx.getToken(b);
        },
      ],
    ] as const)(
      "rejects two anonymous providers across both getters (%s)",
      async (_order, read) => {
        const { fetched, outcome } = await run(read);
        await expect(outcome).rejects.toThrow(/explicit auth keys/);
        expect(fetched).toEqual(["github-secret"]);
      },
    );

    it("returns each provider's own token under distinct explicit keys", async () => {
      const { fetched, outcome } = await run(async (ctx, github, linear) => ({
        requester: (await ctx.getToken(github, { authKey: "github" })).token,
        approver: (await ctx.approval!.responder.getToken(linear, { authKey: "linear" })).token,
      }));
      await expect(outcome).resolves.toEqual({
        requester: "github-secret",
        approver: "linear-secret",
      });
      expect(fetched).toEqual(["github-secret", "linear-secret"]);
    });
  });

  it("fails an approved call's approver token lookup without starting a sign-in", async () => {
    let starts = 0;
    const provider: AuthorizationDefinition = {
      principalType: "user",
      async getToken() {
        throw requiredError();
      },
      async startAuthorization() {
        starts += 1;
        return { challenge: { url: "https://idp.example/auth" } };
      },
      async completeAuthorization() {
        return { token: "after-signin" };
      },
    };
    const runtime = await createTestRuntime({ tools: [] });
    const execute = createToolExecuteWithAuth({
      scope: "grant-tool",
      execute: async (_input, ctx) => await ctx.approval!.responder.getToken(provider),
    });

    const outcome = runtime.runAsSession({ sessionId: "session_approver_token" }, async () => {
      seedUserPrincipal();
      loadContext().set(CallbackBaseUrlKey, "https://app.example");
      return await execute(
        {},
        {
          messages: [],
          toolCallId: "call_grant",
          approval: {
            responder: {
              attributes: {},
              authenticator: "test-idp",
              principalId: "bob",
              principalType: "user",
            },
          },
        },
      );
    });

    await expect(outcome).rejects.toSatisfy(isConnectionAuthorizationFailedError);
    await expect(outcome).rejects.toMatchObject({
      reason: "approver_authorization_required",
      retryable: false,
    });
    expect(starts).toBe(0);
  });
});
