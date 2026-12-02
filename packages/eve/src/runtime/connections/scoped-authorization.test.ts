import { describe, expect, it, vi } from "vitest";

import { ContextContainer, contextStorage } from "#context/container.js";
import { AuthKey } from "#context/keys.js";
import {
  AuthorizationCompletionsKey,
  PendingAuthorizationResultKey,
  SignInCompletedKey,
} from "#harness/authorization.js";
import {
  completeScopedAuthorization,
  createAuthorizationExecution,
  resolveAuthorizationCallbackUrl,
  stampChallengeDisplayName,
} from "#runtime/connections/scoped-authorization.js";
import type { AuthorizationDefinition, TokenResult } from "#shared/connection-types.js";

function interactiveAuth(
  input: { displayName?: string; connector?: string } = {},
): AuthorizationDefinition {
  const auth: AuthorizationDefinition = {
    principalType: "user",
    async getToken(): Promise<TokenResult> {
      return { token: "tok" };
    },
    async startAuthorization() {
      return { challenge: { url: "https://idp.example/auth" } };
    },
    async completeAuthorization(): Promise<TokenResult> {
      return { token: "fresh" };
    },
  };
  if (input.displayName === undefined && input.connector === undefined) return auth;
  const overrides: {
    displayName?: AuthorizationDefinition["displayName"];
    vercelConnect?: NonNullable<AuthorizationDefinition["vercelConnect"]>;
  } = {};
  if (input.connector !== undefined) {
    overrides.vercelConnect = { connector: input.connector };
  }
  if (input.displayName !== undefined) {
    overrides.displayName = input.displayName;
  }
  return { ...auth, ...overrides };
}

describe("stampChallengeDisplayName", () => {
  it("prefers the definition-level displayName over the strategy's", () => {
    const challenge = { displayName: "Strategy Default", url: "https://idp.example/auth" };

    expect(
      stampChallengeDisplayName(challenge, interactiveAuth({ displayName: "Salesforce" })),
    ).toEqual({
      displayName: "Salesforce",
      url: "https://idp.example/auth",
    });
  });

  it("keeps the strategy-stamped displayName when the definition has none", () => {
    const challenge = { displayName: "Salesforce", url: "https://idp.example/auth" };

    expect(stampChallengeDisplayName(challenge, interactiveAuth())).toBe(challenge);
  });

  it("returns the same challenge object when nothing resolves", () => {
    const challenge = { url: "https://idp.example/auth" };

    expect(stampChallengeDisplayName(challenge, interactiveAuth())).toBe(challenge);
  });
});

describe("resolveAuthorizationCallbackUrl", () => {
  it.each([
    [
      "http://127.0.0.1:2000/eve/v1/connections/notion/callback/wrun_123%3Aauth",
      "http://localhost:2000/eve/v1/connections/notion/callback/wrun_123%3Aauth",
    ],
    [
      "http://[::1]:2000/eve/v1/connections/notion/callback/wrun_123%3Aauth",
      "http://localhost:2000/eve/v1/connections/notion/callback/wrun_123%3Aauth",
    ],
  ])("uses localhost for a Vercel Connect callback at %s", (callbackUrl, expectedUrl) => {
    expect(
      resolveAuthorizationCallbackUrl({
        authorization: interactiveAuth({ connector: "mcp.notion.com/notion" }),
        callbackUrl,
      }),
    ).toBe(expectedUrl);
  });

  it("preserves a custom authorization callback URL", () => {
    const callbackUrl = "http://127.0.0.1:2000/callback";

    expect(resolveAuthorizationCallbackUrl({ authorization: interactiveAuth(), callbackUrl })).toBe(
      callbackUrl,
    );
  });

  it("preserves an HTTPS Vercel Connect callback URL", () => {
    const callbackUrl = "https://agent.example.com/callback";

    expect(
      resolveAuthorizationCallbackUrl({
        authorization: interactiveAuth({ connector: "mcp.notion.com/notion" }),
        callbackUrl,
      }),
    ).toBe(callbackUrl);
  });
});

function pendingContext(
  scope: string,
  options: { readonly batch?: boolean; readonly onCompleted?: (failure?: Error) => void } = {},
) {
  const ctx = new ContextContainer();
  ctx.set(AuthKey, {
    attributes: {},
    authenticator: "test-idp",
    issuer: "test-idp",
    principalId: "user-1",
    principalType: "user",
  });
  ctx.set(PendingAuthorizationResultKey, [
    {
      attemptId: `attempt-${scope}`,
      callback: { method: "GET", params: { code: "oauth-code" } },
      hookUrl: `https://agent.example.com/callback/${scope}`,
      name: scope,
    },
  ]);
  if (options.onCompleted !== undefined) {
    ctx.setVirtualContext(SignInCompletedKey, async (_result, failure) => {
      options.onCompleted?.(failure);
    });
  }
  if (options.batch === true) {
    ctx.setVirtualContext(AuthorizationCompletionsKey, new Map());
  }
  return ctx;
}

describe("completeScopedAuthorization coalescing", () => {
  it("shares one in-flight exchange and afterComplete hook across concurrent callers", async () => {
    let release = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const completeAuthorization = vi.fn(async (): Promise<TokenResult> => {
      await gate;
      return { token: "fresh-token" };
    });
    const getToken = vi.fn(async (): Promise<TokenResult> => {
      throw new Error("should read cached token");
    });
    const afterComplete = vi.fn(async () => {});
    const reported: (Error | undefined)[] = [];
    const ctx = pendingContext("weather", {
      onCompleted: (failure) => reported.push(failure),
    });
    const authorization: AuthorizationDefinition = {
      principalType: "user",
      completeAuthorization,
      getToken,
      async startAuthorization() {
        return { challenge: { url: "https://idp.example/auth" } };
      },
    };
    const scoped = {
      authorization,
      connection: { url: "" },
      scope: "weather",
    };

    const [first, second] = await contextStorage.run(ctx, async () => {
      const execA = createAuthorizationExecution({
        completeAuthorization: (input) => completeScopedAuthorization(input, afterComplete),
      });
      const execB = createAuthorizationExecution({
        completeAuthorization: (input) => completeScopedAuthorization(input, afterComplete),
      });
      const pending = Promise.all([
        execA.getToken(scoped).then((token) => ({
          justAuthorized: execA.isJustAuthorized(scoped),
          token,
        })),
        execB.getToken(scoped).then((token) => ({
          justAuthorized: execB.isJustAuthorized(scoped),
          token,
        })),
      ]);
      release();
      return await pending;
    });

    expect(completeAuthorization).toHaveBeenCalledOnce();
    expect(afterComplete).toHaveBeenCalledOnce();
    expect(getToken).not.toHaveBeenCalled();
    expect(reported).toEqual([undefined]);
    expect(first).toEqual({ justAuthorized: true, token: { token: "fresh-token" } });
    expect(second).toEqual({ justAuthorized: true, token: { token: "fresh-token" } });
  });

  it("replays a retryable failure to sibling callers in the same batch, then allows retry after the batch", async () => {
    const failure = new Error("transient exchange failure");
    const completeAuthorization = vi.fn(async (): Promise<TokenResult> => {
      throw failure;
    });
    const reported: (Error | undefined)[] = [];
    const ctx = pendingContext("weather", {
      batch: true,
      onCompleted: (err) => reported.push(err),
    });
    const authorization: AuthorizationDefinition = {
      principalType: "user",
      completeAuthorization,
      async getToken(): Promise<TokenResult> {
        return { token: "tok" };
      },
      async startAuthorization() {
        return { challenge: { url: "https://idp.example/auth" } };
      },
    };
    const scoped = {
      authorization,
      connection: { url: "" },
      scope: "weather",
    };

    await contextStorage.run(ctx, async () => {
      await expect(completeScopedAuthorization(scoped)).rejects.toBe(failure);
      await expect(completeScopedAuthorization(scoped)).rejects.toBe(failure);
      ctx.delete(AuthorizationCompletionsKey);
      expect(await completeScopedAuthorization(scoped)).toBe(false);
    });

    expect(completeAuthorization).toHaveBeenCalledOnce();
    expect(reported).toEqual([failure]);
  });
});
