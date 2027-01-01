import { CONNECTION_AUTHORIZATION_IN_FLIGHT_TOKENS_KEY_NAME } from "#context/key-names.js";
import {
  isScopedAuthorizationRequiredError,
  type ScopedAuthorization,
  ScopedAuthorizationRequiredError,
} from "#shared/authorization-errors.js";
import {
  resolveAuthorizationCallbackUrl,
  stampChallengeDisplayName,
  vercelConnectCallbackUrl,
} from "#shared/authorization-callback-url.js";
export {
  isScopedAuthorizationRequiredError,
  resolveAuthorizationCallbackUrl,
  type ScopedAuthorization,
  type ScopedAuthorizationRequiredError,
  stampChallengeDisplayName,
  vercelConnectCallbackUrl,
};
import {
  type AlsContext,
  type ContextContainer,
  contextStorage,
  loadContext,
} from "#context/container.js";
import { ContextKey } from "#context/key.js";
import {
  ConnectionAuthorizationFailedError,
  ConnectionAuthorizationRequiredError,
  isConnectionAuthorizationRequiredError,
} from "#connections/errors.js";
import { isAsyncIterable } from "#shared/async-iterable.js";
import type { AuthorizationSignal } from "#harness/authorization.js";
import { toError } from "#shared/errors.js";
import type { JsonValue } from "#shared/json.js";
import {
  evictCachedToken,
  readCachedToken,
  writeCachedToken,
} from "#connections/runtime/authorization-tokens.js";
import {
  principalKey,
  resolveConnectionPrincipal,
  resolveConnectionPrincipalFromAuth,
} from "#connections/runtime/principal.js";
import { AuthKey } from "#context/keys.js";
import { readSessionSchedule } from "#context/session-schedule.js";
import {
  type ConnectionPrincipal,
  type InteractiveAuthorizationDefinition,
  supportsInteractiveAuthorization,
  type TokenResult,
} from "#shared/connection-types.js";

interface InFlightTokenEntry {
  readonly promise: Promise<TokenResult>;
  readonly rejectedToken?: string;
}

type InFlightTokenMap = Map<string, InFlightTokenEntry>;

const ConnectionAuthorizationInFlightTokensKey = new ContextKey<InFlightTokenMap>(
  CONNECTION_AUTHORIZATION_IN_FLIGHT_TOKENS_KEY_NAME,
  { persistence: "virtual" },
);

function inFlightTokenMap(ctx: AlsContext): InFlightTokenMap {
  const existing = ctx.get(ConnectionAuthorizationInFlightTokensKey);
  if (existing !== undefined) return existing;
  const map: InFlightTokenMap = new Map();
  (ctx as ContextContainer).setVirtualContext(ConnectionAuthorizationInFlightTokensKey, map);
  return map;
}

function inFlightTokenKey(cacheScope: string, key: string): string {
  return `${cacheScope}\0${key}`;
}

const providerKeys = new WeakMap<object, string>();

function authorizationKey(input: ScopedAuthorization): string {
  const base = input.instanceId ?? input.scope;
  const provider = input.providerIdentity;
  if (provider === undefined) return base;
  let key = providerKeys.get(provider);
  if (key === undefined) {
    key = crypto.randomUUID();
    providerKeys.set(provider, key);
  }
  return `${base}\0${key}\0${input.connection.url}`;
}

const scopedCompletions = new WeakMap<object, Map<string, Promise<void>>>();

export function createAuthorizationExecution(
  options: {
    readonly completeAuthorization?: typeof completeScopedAuthorization;
  } = {},
) {
  const justAuthorized = new Set<string>();

  async function complete(
    scoped: ScopedAuthorization,
    completeOptions?: { readonly afterComplete?: () => Promise<void> },
  ): Promise<void> {
    const key = authorizationKey(scoped);
    if (
      !justAuthorized.has(key) &&
      (await (options.completeAuthorization ?? completeScopedAuthorization)(
        scoped,
        completeOptions,
      ))
    ) {
      justAuthorized.add(key);
    }
  }

  function requireAuth(scoped: ScopedAuthorization, cause?: unknown): never {
    throw new ScopedAuthorizationRequiredError(
      scoped,
      justAuthorized.has(authorizationKey(scoped)),
      cause,
    );
  }

  return {
    complete,
    isJustAuthorized(scoped: ScopedAuthorization): boolean {
      return justAuthorized.has(authorizationKey(scoped));
    },
    async getToken(scoped: ScopedAuthorization): Promise<TokenResult> {
      await complete(scoped);
      try {
        return await resolveScopedToken(scoped);
      } catch (error) {
        if (!isConnectionAuthorizationRequiredError(error)) {
          throw error;
        }
        return requireAuth(scoped, error);
      }
    },
    async getResponderToken(scoped: ScopedAuthorization): Promise<TokenResult> {
      try {
        return await resolveScopedToken(scoped);
      } catch (error) {
        if (!isConnectionAuthorizationRequiredError(error)) {
          throw error;
        }
        throw new ConnectionAuthorizationFailedError(scoped.scope, {
          message: `The approver of "${scoped.scope}" has no token for this provider, and an approved call doesn't start a sign-in.`,
          reason: "approver_authorization_required",
          retryable: false,
        });
      }
    },
    requireAuth,
    async handleError(error: unknown, scoped?: ScopedAuthorization): Promise<AuthorizationSignal> {
      if (scoped !== undefined && isConnectionAuthorizationRequiredError(error)) {
        return await handleAuthorizationError(
          new ScopedAuthorizationRequiredError(
            scoped,
            justAuthorized.has(authorizationKey(scoped)),
            error,
          ),
          { evictToken: false },
        );
      }
      return await handleAuthorizationError(error);
    },
    run: executeWithAuthorization,
  };
}

export async function handleAuthorizationError(
  error: unknown,
  options: { readonly evictToken: boolean } = { evictToken: true },
): Promise<AuthorizationSignal> {
  if (!isScopedAuthorizationRequiredError(error)) {
    throw error;
  }
  const { scoped } = error;
  if (error.justAuthorized) {
    throw new ConnectionAuthorizationFailedError(scoped.scope, {
      message: `Authorization for "${scoped.scope}" failed: the service rejected the token immediately after authorization.`,
      reason: "token_rejected_after_authorization",
      retryable: false,
    });
  }

  const store = contextStorage.getStore();
  if (
    store !== undefined &&
    readSessionSchedule(store) !== undefined &&
    supportsInteractiveAuthorization(scoped.authorization)
  ) {
    throw new ConnectionAuthorizationFailedError(scoped.scope, {
      message: `Sign-in to "${scoped.scope}" isn't asked for in a scheduled run. Tell the user this action needs ${scoped.scope} access, and that they can sign in by asking for it in a conversation.`,
      reason: "sign_in_unavailable",
      retryable: false,
    });
  }

  const [{ liveProjection }, { terminalSignInFailure }] = await Promise.all([
    import("#harness/session-machine/current.js"),
    import("#execution/hitl/sign-in-callbacks.js"),
  ]);
  const projection = liveProjection(store);
  const refused =
    projection === undefined
      ? undefined
      : terminalSignInFailure(projection, {
          grant: scoped.authorization.vercelConnect?.connector,
          name: scoped.scope,
          principal: resolveScopedPrincipal(scoped),
        });
  if (refused !== undefined && refused.outcome !== "failed") {
    throw new ConnectionAuthorizationFailedError(scoped.scope, {
      message: `Sign-in to "${scoped.scope}" ended without being completed in this turn, so it won't be asked for again. Tell the user this action needs ${scoped.scope} access, and that they can ask for it again to sign in.`,
      reason: "sign_in_cancelled",
      retryable: false,
    });
  }
  if (refused !== undefined) {
    throw new ConnectionAuthorizationFailedError(scoped.scope, {
      message: `Authorization for "${scoped.scope}" already failed in this turn and can't be retried${refused.reason === undefined ? "." : `: ${refused.reason}`}`,
      ...(refused.reason !== undefined && { reason: refused.reason }),
      retryable: false,
    });
  }

  if (options.evictToken) {
    await evictScopedToken(scoped);
  }
  const signal = await startScopedAuthorization(scoped);
  if (signal !== undefined) {
    return signal;
  }

  if (supportsInteractiveAuthorization(scoped.authorization)) {
    throw new ConnectionAuthorizationFailedError(scoped.scope, {
      message: `Authorization for "${scoped.scope}" requires sign-in, but no authorization callback URL could be minted for this run (missing session context).`,
      reason: "authorization_callback_unavailable",
      retryable: false,
    });
  }
  throw error.cause ?? new ConnectionAuthorizationRequiredError(scoped.scope);
}

function executeWithAuthorization(
  execute: () => unknown,
): Promise<unknown> | AsyncIterable<unknown> {
  try {
    const output = execute();
    return isAsyncIterable(output)
      ? handleIterable(output)
      : Promise.resolve(output).catch(handleAuthorizationError);
  } catch (error) {
    return handleAuthorizationError(error);
  }
}

async function* handleIterable(output: AsyncIterable<unknown>): AsyncIterable<unknown> {
  try {
    for await (const value of output) {
      yield value;
    }
  } catch (error) {
    yield await handleAuthorizationError(error);
  }
}

export async function resolveScopedToken(input: ScopedAuthorization): Promise<TokenResult> {
  return await resolveScopedTokenInternal(input);
}

export async function refetchScopedToken(
  input: ScopedAuthorization,
  rejectedToken: string,
): Promise<TokenResult> {
  return await resolveScopedTokenInternal(input, rejectedToken);
}

async function resolveScopedTokenInternal(
  input: ScopedAuthorization,
  rejectedToken?: string,
): Promise<TokenResult> {
  const { authorization, connection } = input;
  const cacheScope = authorizationKey(input);

  const ctx = contextStorage.getStore();
  const principal = resolveScopedPrincipal(input, ctx);

  if (ctx === undefined) {
    if (rejectedToken !== undefined) {
      try {
        await authorization.evict?.({ connection, principal });
      } catch {}
    }
    return await authorization.getToken({ connection, principal });
  }

  const key = principalKey(principal);
  const cached = readCachedToken(ctx, cacheScope, key);
  if (cached !== undefined && (rejectedToken === undefined || cached.token !== rejectedToken)) {
    return cached;
  }

  const inflight = inFlightTokenMap(ctx);
  const flightKey = inFlightTokenKey(cacheScope, key);
  const existing = inflight.get(flightKey);
  if (
    existing !== undefined &&
    (rejectedToken === undefined || existing.rejectedToken === rejectedToken)
  ) {
    return await existing.promise;
  }

  if (rejectedToken !== undefined) {
    evictCachedToken(ctx, cacheScope, key);
  }
  const flight = Promise.withResolvers<TokenResult>();
  const entry: InFlightTokenEntry =
    rejectedToken === undefined
      ? { promise: flight.promise }
      : { promise: flight.promise, rejectedToken };
  inflight.set(flightKey, entry);
  try {
    if (rejectedToken !== undefined) {
      try {
        await authorization.evict?.({ connection, principal });
      } catch {}
    }
    const result = await authorization.getToken({ connection, principal });
    if (
      ctx.get(ConnectionAuthorizationInFlightTokensKey) === inflight &&
      inflight.get(flightKey) === entry
    ) {
      writeCachedToken(ctx, cacheScope, key, result);
    }
    flight.resolve(result);
    return result;
  } catch (error) {
    flight.reject(error);
    void flight.promise.catch(() => {});
    throw error;
  } finally {
    if (
      ctx.get(ConnectionAuthorizationInFlightTokensKey) === inflight &&
      inflight.get(flightKey) === entry
    ) {
      inflight.delete(flightKey);
    }
  }
}

export async function evictScopedToken(
  input: ScopedAuthorization,
  matches?: (token: string) => boolean,
): Promise<boolean> {
  const { authorization, connection } = input;
  const cacheScope = authorizationKey(input);
  const ctx = contextStorage.getStore();
  if (ctx === undefined) return false;
  let principal;
  try {
    principal = resolveScopedPrincipal(input, ctx);
    const key = principalKey(principal);
    if (matches !== undefined) {
      const cached = readCachedToken(ctx, cacheScope, key);
      if (cached === undefined || !matches(cached.token)) return false;
    }
    ctx.get(ConnectionAuthorizationInFlightTokensKey)?.delete(inFlightTokenKey(cacheScope, key));
    evictCachedToken(ctx, cacheScope, key);
  } catch {
    return false;
  }
  try {
    await authorization.evict?.({ connection, principal });
  } catch {}
  return true;
}

export async function completeScopedAuthorization(
  input: ScopedAuthorization,
  options?: { readonly afterComplete?: () => Promise<void> },
): Promise<boolean> {
  const { scope, authorization, connection } = input;
  if (!supportsInteractiveAuthorization(authorization)) return false;

  const ctx: AlsContext = loadContext();
  const [{ SignInCompletedKey }, { consumeAuthorizationResult }] = await Promise.all([
    import("#harness/authorization.js"),
    import("#execution/hitl/authorization-attempts.js"),
  ]);
  const report = ctx.get(SignInCompletedKey);
  const owner: object = report ?? ctx;
  const result = consumeAuthorizationResult(scope, input.instanceId, ctx);
  if (result === undefined) {
    const completions = scopedCompletions.get(owner);
    if (completions === undefined || completions.size === 0) return false;
    const key = tryCompletionKey(input, ctx);
    const pending = key === undefined ? undefined : completions.get(key);
    if (pending === undefined) return false;
    await pending;
    return true;
  }

  const key = tryCompletionKey(input, ctx, result.principal);
  const run = async (): Promise<void> => {
    try {
      if (result.callback.params.error !== undefined) {
        const { SIGN_IN_DECLINED } = await import("#harness/hitl/sign-ins.js");
        if (result.callback.params.error === SIGN_IN_DECLINED)
          throw new ConnectionAuthorizationFailedError(scope, {
            message: `Sign-in to "${scope}" was declined.`,
            reason: SIGN_IN_DECLINED,
            retryable: false,
          });
      }
      const interactive = authorization as InteractiveAuthorizationDefinition<JsonValue>;
      const principal = result.principal ?? resolveScopedPrincipal(input, ctx);
      const token = await interactive.completeAuthorization({
        callbackUrl: result.hookUrl,
        connection,
        principal,
        resume: result.resume,
        callback: result.callback,
      });
      const cacheScope = authorizationKey(input);
      const cacheKey = principalKey(principal);
      ctx
        .get(ConnectionAuthorizationInFlightTokensKey)
        ?.delete(inFlightTokenKey(cacheScope, cacheKey));
      writeCachedToken(ctx, cacheScope, cacheKey, token);
    } catch (error) {
      await report?.(result, toError(error));
      throw error;
    }
    await report?.(result);
    await options?.afterComplete?.();
  };

  if (key === undefined) {
    await run();
    return true;
  }

  let completions = scopedCompletions.get(owner);
  if (completions === undefined) {
    completions = new Map();
    scopedCompletions.set(owner, completions);
  }
  const completion = run();
  completion.catch(() => {});
  completions.set(key, completion);
  try {
    await completion;
    return true;
  } finally {
    if (report === undefined && completions.get(key) === completion) {
      completions.delete(key);
    }
  }
}

function tryCompletionKey(
  input: ScopedAuthorization,
  ctx: AlsContext,
  resolvedPrincipal?: ConnectionPrincipal,
): string | undefined {
  let principal = resolvedPrincipal;
  if (principal === undefined) {
    try {
      principal = resolveConnectionPrincipalFromAuth(
        input.scope,
        input.authorization,
        input.boundResponder ?? ctx.get(AuthKey),
        ctx,
      );
    } catch {
      return undefined;
    }
  }
  return JSON.stringify([authorizationKey(input), principalKey(principal)]);
}

async function startScopedAuthorization(
  input: ScopedAuthorization,
): Promise<AuthorizationSignal | undefined> {
  const { scope, authorization, connection } = input;
  if (!supportsInteractiveAuthorization(authorization)) return undefined;

  const [{ requestAuthorization }, { createAuthorizationAttempt }] = await Promise.all([
    import("#harness/authorization.js"),
    import("#execution/hitl/authorization-attempts.js"),
  ]);
  const ctx: AlsContext = loadContext();
  const attempt = await createAuthorizationAttempt(scope, ctx);
  if (attempt === undefined) return undefined;

  const interactive = authorization as InteractiveAuthorizationDefinition<JsonValue>;
  const principal = resolveScopedPrincipal(input);
  const requester = input.boundResponder ?? ctx.get(AuthKey) ?? undefined;
  const callbackUrl = resolveAuthorizationCallbackUrl({
    authorization,
    callbackUrl: attempt.hookUrl,
  });
  const { challenge, resume } = await interactive.startAuthorization({
    callbackUrl,
    connection,
    principal,
  });
  return requestAuthorization([
    {
      attemptId: attempt.attemptId,
      challenge: stampChallengeDisplayName(challenge, authorization),
      grant: authorization.vercelConnect?.connector,
      hookUrl: callbackUrl,
      instanceId: input.instanceId,
      name: scope,
      principal,
      principalId: requester?.principalId,
      requester,
      resume,
    },
  ]);
}

function resolveScopedPrincipal(input: ScopedAuthorization, ctx?: AlsContext) {
  return input.boundResponder === undefined
    ? resolveConnectionPrincipal(input.scope, input.authorization, ctx)
    : resolveConnectionPrincipalFromAuth(
        input.scope,
        input.authorization,
        input.boundResponder,
        ctx,
      );
}
