import { describe, expect, it, vi } from "vitest";

import {
  ConnectionAuthorizationFailedError,
  ConnectionAuthorizationRequiredError,
} from "#connections/errors.js";
import { ContextContainer, contextStorage } from "#context/container.js";
import { AuthKey, SessionIdKey } from "#context/keys.js";
import {
  isAuthorizationSignal,
  PendingAuthorizationResultKey,
  SignInCompletedKey,
} from "#harness/authorization.js";
import { CallbackBaseUrlKey } from "#execution/hitl/authorization-attempts.js";
import { readCachedToken } from "#connections/runtime/authorization-tokens.js";
import {
  createAuthorizationExecution,
  evictScopedToken,
  refetchScopedToken,
  resolveAuthorizationCallbackUrl,
  resolveScopedToken,
  type ScopedAuthorization,
  stampChallengeDisplayName,
} from "#connections/runtime/scoped-authorization.js";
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

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, reject, resolve };
}

function userAuth(principalId: string) {
  return {
    attributes: {},
    authenticator: "test-idp",
    issuer: "test-idp",
    principalId,
    principalType: "user" as const,
  };
}

describe("parallel completion of a shared sign-in", () => {
  function setupParallelSignIn(input: {
    readonly callbackParams?: Readonly<Record<string, string>>;
    readonly completeAuthorization: () => Promise<TokenResult>;
    readonly instanceId?: string;
    readonly onReport?: () => Promise<void>;
  }) {
    const ctx = new ContextContainer();
    const alice = userAuth("alice");
    ctx.set(AuthKey, alice);
    ctx.set(SessionIdKey, "session-parallel");
    ctx.set(CallbackBaseUrlKey, "https://agent.example.com");
    const report = vi.fn(async () => {
      await input.onReport?.();
    });
    ctx.setVirtualContext(SignInCompletedKey, report);
    ctx.set(PendingAuthorizationResultKey, [
      {
        attemptId: "attempt-1",
        callback: { method: "GET", params: input.callbackParams ?? { code: "oauth-code" } },
        hookUrl: "https://agent.example.com/callback",
        ...(input.instanceId !== undefined && { instanceId: input.instanceId }),
        name: "weather",
        principal: { attributes: {}, id: "alice", issuer: "test-idp", type: "user" },
      },
    ]);

    const getToken = vi.fn(async (): Promise<TokenResult> => {
      throw new ConnectionAuthorizationRequiredError("weather");
    });
    const startAuthorization = vi.fn(async ({ callbackUrl }: { callbackUrl: string }) => ({
      challenge: { url: `https://idp.example/auth?cb=${callbackUrl}` },
    }));
    const completeAuthorization = vi.fn(input.completeAuthorization);
    const scoped: ScopedAuthorization = {
      authorization: {
        completeAuthorization,
        getToken,
        principalType: "user",
        startAuthorization,
      },
      connection: { url: "" },
      ...(input.instanceId !== undefined && { instanceId: input.instanceId }),
      scope: "weather",
    };

    return { completeAuthorization, ctx, getToken, report, scoped, startAuthorization };
  }

  it("lets parallel calls share one async token exchange without opening a second sign-in", async () => {
    const exchange = deferred<TokenResult>();
    const settlement = deferred();
    const events: string[] = [];
    const { completeAuthorization, ctx, getToken, report, scoped, startAuthorization } =
      setupParallelSignIn({
        completeAuthorization: async () => {
          events.push("exchange:start");
          const token = await exchange.promise;
          events.push("exchange:end");
          return token;
        },
        onReport: async () => {
          events.push("report:start");
          await settlement.promise;
          events.push("report:end");
        },
      });

    const firstExec = createAuthorizationExecution();
    const secondExec = createAuthorizationExecution();

    await contextStorage.run(ctx, async () => {
      const first = firstExec.run(async () => {
        const token = await firstExec.getToken(scoped);
        events.push("first:resolved");
        return token;
      });
      const second = secondExec.run(async () => {
        const token = await secondExec.getToken(scoped);
        events.push("second:resolved");
        return token;
      });

      exchange.resolve({ token: "fresh-token" });
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(events).toEqual(["exchange:start", "exchange:end", "report:start"]);

      settlement.resolve();
      const [firstResult, secondResult] = await Promise.all([first, second]);

      expect(isAuthorizationSignal(firstResult)).toBe(false);
      expect(isAuthorizationSignal(secondResult)).toBe(false);
      expect(firstResult).toEqual({ token: "fresh-token" });
      expect(secondResult).toEqual({ token: "fresh-token" });
      expect(completeAuthorization).toHaveBeenCalledTimes(1);
      expect(getToken).not.toHaveBeenCalled();
      expect(startAuthorization).not.toHaveBeenCalled();
      expect(report).toHaveBeenCalledTimes(1);
      expect(firstExec.isJustAuthorized(scoped)).toBe(true);
      expect(secondExec.isJustAuthorized(scoped)).toBe(true);
    });
  });

  it.each<{
    readonly callbackParams: Readonly<Record<string, string>>;
    readonly completeAuthorization: () => Promise<TokenResult>;
    readonly expectedMessage: string;
    readonly expectedReason: string | undefined;
    readonly label: string;
  }>([
    {
      callbackParams: { error: "access_denied" },
      completeAuthorization: async () => ({ token: "unused" }),
      expectedMessage: 'Sign-in to "weather" was declined.',
      expectedReason: "access_denied",
      label: "declined sign-in",
    },
    {
      callbackParams: { code: "oauth-code" },
      completeAuthorization: async () => {
        await new Promise((resolve) => setTimeout(resolve, 10));
        throw new Error("token endpoint 502");
      },
      expectedMessage: "token endpoint 502",
      expectedReason: undefined,
      label: "failed code exchange",
    },
  ])(
    "propagates the owner's error to parallel waiters on $label without opening a second sign-in",
    async ({ callbackParams, completeAuthorization, expectedMessage, expectedReason }) => {
      const { ctx, getToken, report, scoped, startAuthorization } = setupParallelSignIn({
        callbackParams,
        completeAuthorization,
      });

      const firstExec = createAuthorizationExecution();
      const secondExec = createAuthorizationExecution();

      await contextStorage.run(ctx, async () => {
        const [first, second] = await Promise.allSettled([
          firstExec.run(() => firstExec.getToken(scoped)),
          secondExec.run(() => secondExec.getToken(scoped)),
        ]);

        expect(first.status).toBe("rejected");
        expect(second.status).toBe("rejected");
        if (first.status !== "rejected" || second.status !== "rejected") return;
        expect(first.reason).toBe(second.reason);
        expect((first.reason as Error).message).toBe(expectedMessage);
        if (expectedReason !== undefined) {
          expect(first.reason).toBeInstanceOf(ConnectionAuthorizationFailedError);
          expect((first.reason as ConnectionAuthorizationFailedError).reason).toBe(expectedReason);
        }
        expect(getToken).not.toHaveBeenCalled();
        expect(startAuthorization).not.toHaveBeenCalled();
        expect(report).toHaveBeenCalledTimes(1);
      });
    },
  );

  it("settles external and internal access_denied callbacks as non-retryable declined without invoking completeAuthorization while still verifying state on external code callbacks", async () => {
    const completeAuthorization = vi.fn(
      async ({
        callback,
        resume,
      }: {
        callback: { params: Record<string, string> };
        resume?: unknown;
      }) => {
        const expectedState = (resume as { state?: string } | undefined)?.state;
        if (callback.params.state !== expectedState) {
          throw new ConnectionAuthorizationFailedError("weather", {
            message: "Invalid OAuth state.",
            reason: "invalid_state",
            retryable: true,
          });
        }
        if (callback.params.code === undefined) {
          throw new Error("OAuth code is missing.");
        }
        return { token: `token:${callback.params.code}` };
      },
    );
    const makeCtx = (
      callbackParams: Readonly<Record<string, string>>,
      source: "external" | "internal",
    ) => {
      const ctx = new ContextContainer();
      ctx.set(AuthKey, {
        attributes: {},
        authenticator: "test-idp",
        issuer: "test-idp",
        principalId: "alice",
        principalType: "user",
      });
      ctx.set(SessionIdKey, "sess-1");
      ctx.set(CallbackBaseUrlKey, "https://agent.example.com");
      ctx.set(PendingAuthorizationResultKey, [
        {
          attemptId: "attempt-weather",
          callback: { method: "GET", params: callbackParams },
          hookUrl: "https://agent.example.com/callback",
          name: "weather",
          principal: { id: "alice", issuer: "test-idp", type: "user" },
          resume: { state: "expected-state" },
          source,
        },
      ]);
      return ctx;
    };
    const scoped: ScopedAuthorization = {
      authorization: {
        completeAuthorization,
        getToken: async () => {
          throw new ConnectionAuthorizationRequiredError("weather");
        },
        principalType: "user",
        startAuthorization: async () => ({
          challenge: { url: "https://idp.example/auth" },
          resume: { state: "expected-state" },
        }),
      },
      connection: { url: "https://weather.example" },
      scope: "weather",
    };

    const externalDeclineExec = createAuthorizationExecution();
    await contextStorage.run(makeCtx({ error: "access_denied" }, "external"), async () => {
      await expect(
        externalDeclineExec.run(() => externalDeclineExec.getToken(scoped)),
      ).rejects.toMatchObject({
        reason: "access_denied",
        retryable: false,
      });
    });
    expect(completeAuthorization).toHaveBeenCalledTimes(0);

    const internalDeclineExec = createAuthorizationExecution();
    await contextStorage.run(makeCtx({ error: "access_denied" }, "internal"), async () => {
      await expect(
        internalDeclineExec.run(() => internalDeclineExec.getToken(scoped)),
      ).rejects.toMatchObject({
        reason: "access_denied",
        retryable: false,
      });
    });
    expect(completeAuthorization).toHaveBeenCalledTimes(0);

    const badStateExec = createAuthorizationExecution();
    await contextStorage.run(
      makeCtx({ code: "unverified-code", state: "wrong-state" }, "external"),
      async () => {
        await expect(badStateExec.run(() => badStateExec.getToken(scoped))).rejects.toMatchObject({
          reason: "invalid_state",
          retryable: true,
        });
      },
    );
    expect(completeAuthorization).toHaveBeenCalledTimes(1);

    const validExec = createAuthorizationExecution();
    await contextStorage.run(
      makeCtx({ code: "valid-code", state: "expected-state" }, "external"),
      async () => {
        await expect(validExec.run(() => validExec.getToken(scoped))).resolves.toEqual({
          token: "token:valid-code",
        });
      },
    );
    expect(completeAuthorization).toHaveBeenCalledTimes(2);
  });

  it("never shares an in-flight completion with a different principal or instance", async () => {
    const exchange = deferred<TokenResult>();
    const { ctx, scoped, startAuthorization } = setupParallelSignIn({
      completeAuthorization: () => exchange.promise,
      instanceId: "inst-a",
    });

    const aliceExec = createAuthorizationExecution();
    const bobExec = createAuthorizationExecution();
    const otherInstanceExec = createAuthorizationExecution();

    await contextStorage.run(ctx, async () => {
      const aliceCall = aliceExec.run(() => aliceExec.getToken(scoped));
      const bobResult = await bobExec.run(() =>
        bobExec.getToken({ ...scoped, boundResponder: userAuth("bob") }),
      );
      const otherInstanceResult = await otherInstanceExec.run(() =>
        otherInstanceExec.getToken({ ...scoped, instanceId: "inst-b" }),
      );

      expect(isAuthorizationSignal(bobResult)).toBe(true);
      expect(isAuthorizationSignal(otherInstanceResult)).toBe(true);
      expect(startAuthorization).toHaveBeenCalledTimes(2);

      exchange.resolve({ token: "alice-token" });
      expect(await aliceCall).toEqual({ token: "alice-token" });
    });
  });

  it("retains a settled failure for staggered calls in one batch without blocking a later retry", async () => {
    const { ctx, scoped, startAuthorization } = setupParallelSignIn({
      completeAuthorization: async () => {
        throw new Error("token endpoint 502");
      },
    });

    await contextStorage.run(ctx, async () => {
      const firstExec = createAuthorizationExecution();
      await expect(firstExec.run(() => firstExec.getToken(scoped))).rejects.toThrow(
        "token endpoint 502",
      );

      const staggeredExec = createAuthorizationExecution();
      await expect(staggeredExec.run(() => staggeredExec.getToken(scoped))).rejects.toThrow(
        "token endpoint 502",
      );
      expect(startAuthorization).not.toHaveBeenCalled();

      ctx.delete(SignInCompletedKey);

      const retryExec = createAuthorizationExecution();
      const retrySignal = await retryExec.run(() => retryExec.getToken(scoped));
      expect(isAuthorizationSignal(retrySignal)).toBe(true);
      expect(startAuthorization).toHaveBeenCalledTimes(1);
    });
  });
});

describe("resolveScopedToken", () => {
  it("coalesces concurrent getToken calls for the same scope and principal", async () => {
    let release!: (value: TokenResult) => void;
    const getToken = vi.fn(
      () =>
        new Promise<TokenResult>((resolve) => {
          release = resolve;
        }),
    );
    const ctx = new ContextContainer();
    const input = {
      authorization: { getToken, principalType: "app" as const },
      connection: { url: "" },
      scope: "slack",
    };

    const [first, second] = await contextStorage.run(ctx, async () => {
      const a = resolveScopedToken(input);
      const b = resolveScopedToken(input);
      release({ token: "tok_1" });
      return await Promise.all([a, b]);
    });

    expect(getToken).toHaveBeenCalledTimes(1);
    expect(first).toEqual({ token: "tok_1" });
    expect(second).toEqual({ token: "tok_1" });
  });

  it("shares a rejected fetch across concurrent callers and does not cache the failure", async () => {
    const firstAttempt = Promise.withResolvers<TokenResult>();
    const getToken = vi
      .fn<() => Promise<TokenResult>>()
      .mockReturnValueOnce(firstAttempt.promise)
      .mockResolvedValueOnce({ token: "tok_2" });
    const ctx = new ContextContainer();
    const input = {
      authorization: { getToken, principalType: "app" as const },
      connection: { url: "" },
      scope: "slack",
    };

    await contextStorage.run(ctx, async () => {
      const a = resolveScopedToken(input);
      const b = resolveScopedToken(input);
      firstAttempt.reject(new Error("transient"));
      await expect(a).rejects.toThrow("transient");
      await expect(b).rejects.toThrow("transient");
      await expect(resolveScopedToken(input)).resolves.toEqual({ token: "tok_2" });
    });

    expect(getToken).toHaveBeenCalledTimes(2);
  });

  it("does not coalesce concurrent calls across different scopes, instanceIds, or principals", async () => {
    const getToken = vi.fn(
      async ({
        principal,
      }: {
        readonly principal: { readonly type: string; readonly id?: string };
      }) => ({
        token: `tok_${principal.id ?? "app"}`,
      }),
    );
    const ctx = new ContextContainer();
    ctx.set(AuthKey, {
      attributes: {},
      authenticator: "idp",
      principalId: "alice",
      principalType: "user",
    });

    await contextStorage.run(ctx, async () => {
      const [scopeA, scopeB, instA, aliceTok, bobTok] = await Promise.all([
        resolveScopedToken({
          authorization: { getToken, principalType: "app" },
          connection: { url: "" },
          scope: "slack",
        }),
        resolveScopedToken({
          authorization: { getToken, principalType: "app" },
          connection: { url: "" },
          scope: "linear",
        }),
        resolveScopedToken({
          authorization: { getToken, principalType: "app" },
          connection: { url: "" },
          instanceId: "inst-1",
          scope: "slack",
        }),
        resolveScopedToken({
          authorization: { getToken, principalType: "user" },
          connection: { url: "" },
          scope: "github",
        }),
        resolveScopedToken({
          authorization: { getToken, principalType: "user" },
          boundResponder: {
            attributes: {},
            authenticator: "idp",
            principalId: "bob",
            principalType: "user",
          },
          connection: { url: "" },
          scope: "github",
        }),
      ]);

      expect(scopeA.token).toBe("tok_app");
      expect(scopeB.token).toBe("tok_app");
      expect(instA.token).toBe("tok_app");
      expect(aliceTok.token).toBe("tok_alice");
      expect(bobTok.token).toBe("tok_bob");
    });

    expect(getToken).toHaveBeenCalledTimes(5);
  });

  it("does not write back an evicted in-flight token or interfere with a newer flight", async () => {
    const first = Promise.withResolvers<TokenResult>();
    const second = Promise.withResolvers<TokenResult>();
    const getToken = vi
      .fn<() => Promise<TokenResult>>()
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise);
    const ctx = new ContextContainer();
    const input = {
      authorization: { getToken, principalType: "app" as const },
      connection: { url: "" },
      scope: "slack",
    };

    await contextStorage.run(ctx, async () => {
      const stale = resolveScopedToken(input);
      await evictScopedToken(input);
      const fresh = resolveScopedToken(input);

      first.resolve({ token: "tok_stale" });
      await expect(stale).resolves.toEqual({ token: "tok_stale" });
      expect(readCachedToken(ctx, "slack", "app")).toBeUndefined();

      second.resolve({ token: "tok_fresh" });
      await expect(fresh).resolves.toEqual({ token: "tok_fresh" });
      expect(readCachedToken(ctx, "slack", "app")).toEqual({ token: "tok_fresh" });
    });

    expect(getToken).toHaveBeenCalledTimes(2);
  });

  it("drops in-flight entries when ctx.clearVirtualContext() resets the step", async () => {
    const first = Promise.withResolvers<TokenResult>();
    const second = Promise.withResolvers<TokenResult>();
    const getToken = vi
      .fn<() => Promise<TokenResult>>()
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise);
    const ctx = new ContextContainer();
    const input = {
      authorization: { getToken, principalType: "app" as const },
      connection: { url: "" },
      scope: "slack",
    };

    await contextStorage.run(ctx, async () => {
      const earlierStep = resolveScopedToken(input);
      ctx.clearVirtualContext();
      const nextStep = resolveScopedToken(input);

      first.resolve({ token: "tok_old_step" });
      await expect(earlierStep).resolves.toEqual({ token: "tok_old_step" });
      expect(readCachedToken(ctx, "slack", "app")).toBeUndefined();

      second.resolve({ token: "tok_new_step" });
      await expect(nextStep).resolves.toEqual({ token: "tok_new_step" });
      expect(readCachedToken(ctx, "slack", "app")).toEqual({ token: "tok_new_step" });
    });

    expect(getToken).toHaveBeenCalledTimes(2);
  });

  it("does not emit an unhandledRejection when a single caller rejects", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);
    try {
      const ctx = new ContextContainer();
      await contextStorage.run(ctx, async () => {
        await expect(
          resolveScopedToken({
            authorization: {
              getToken: async () => {
                throw new Error("boom");
              },
              principalType: "app",
            },
            connection: { url: "" },
            scope: "slack",
          }),
        ).rejects.toThrow("boom");
      });
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("coalesces concurrent refetchScopedToken calls for the same rejected token onto one refresh flight", async () => {
    const refreshDeferred = Promise.withResolvers<TokenResult>();
    const evict = vi.fn(async () => {});
    const getToken = vi
      .fn<() => Promise<TokenResult>>()
      .mockResolvedValueOnce({ token: "tok_expired" })
      .mockReturnValueOnce(refreshDeferred.promise);
    const ctx = new ContextContainer();
    const input: ScopedAuthorization = {
      authorization: { evict, getToken, principalType: "app" },
      connection: { url: "https://mcp.example.com" },
      scope: "linear",
    };

    await contextStorage.run(ctx, async () => {
      const initial = await resolveScopedToken(input);
      expect(initial.token).toBe("tok_expired");

      const retryA = refetchScopedToken(input, "tok_expired");
      const retryB = refetchScopedToken(input, "tok_expired");
      const retryC = refetchScopedToken(input, "tok_expired");

      refreshDeferred.resolve({ token: "tok_rotated" });
      const results = await Promise.all([retryA, retryB, retryC]);
      expect(results.map((result) => result.token)).toEqual([
        "tok_rotated",
        "tok_rotated",
        "tok_rotated",
      ]);

      const lateRetry = await refetchScopedToken(input, "tok_expired");
      expect(lateRetry.token).toBe("tok_rotated");
      expect(readCachedToken(ctx, "linear", "app")).toEqual({ token: "tok_rotated" });
    });

    expect(evict).toHaveBeenCalledTimes(1);
    expect(getToken).toHaveBeenCalledTimes(2);
  });
});
