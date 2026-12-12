import { sessionCommandHookToken, sessionInboxHookToken } from "#shared/session-inbox-address.js";
import type { AlsContext } from "#context/container.js";
import { ContextKey, type ContextReader } from "#context/key.js";
import { SessionIdKey } from "#context/keys.js";
import { createBrowserCallbackUrl } from "#execution/workflow-callback-url.js";
import {
  CallbackBaseUrlKey,
  PendingAuthorizationResultKey,
  type AuthorizationResult,
} from "#harness/authorization.js";
import { createEveConnectionCallbackRoutePath } from "#protocol/routes.js";
import { createUlid } from "#shared/ulid.js";

export { CallbackBaseUrlKey };

export function hasPendingAuthorizationResult(
  name: string,
  instanceId: string | undefined,
  ctx: Pick<ContextReader, "get"> | undefined,
): boolean {
  const pending = ctx?.get(PendingAuthorizationResultKey);
  if (pending === undefined || pending.length === 0) return false;
  return pending.some(
    (entry) =>
      entry.name === name &&
      (instanceId === undefined ||
        entry.instanceId === undefined ||
        entry.instanceId === instanceId),
  );
}

export function consumeAuthorizationResult(
  name: string,
  instanceId: string | undefined,
  ctx: Pick<AlsContext, "get" | "set" | "delete">,
): AuthorizationResult | undefined {
  const results = ctx.get(PendingAuthorizationResultKey);
  if (!results || results.length === 0) return undefined;

  const index = results.findIndex(
    (result) => result.name === name && result.instanceId === instanceId,
  );
  if (
    index === -1 &&
    instanceId !== undefined &&
    results.some((result) => result.name === name && result.instanceId !== undefined)
  ) {
    throw new Error(
      `Authorization for "${name}" cannot complete because its resolved connection changed while sign-in was pending. Start sign-in again.`,
    );
  }
  if (index === -1) return undefined;

  const result = results[index]!;
  const remaining = results.filter((_, resultIndex) => resultIndex !== index);
  ctx.delete(PendingAuthorizationResultKey);
  if (remaining.length > 0) {
    ctx.set(PendingAuthorizationResultKey, remaining);
  }
  return result;
}

export function getHookUrl(
  name: string,
  attemptId: string,
  ctx: Pick<ContextReader, "get">,
): string | undefined {
  const sessionId = ctx.get(SessionIdKey);
  const baseUrl = ctx.get(CallbackBaseUrlKey);
  const token = ctx.get(AuthorizationHookKey) ?? (sessionId ? authHookToken(sessionId) : undefined);
  if (!token || !baseUrl) return undefined;
  return createBrowserCallbackUrl(
    baseUrl,
    createEveConnectionCallbackRoutePath(name, attemptId, token),
  );
}

export function createAuthorizationAttempt(
  name: string,
  ctx: Pick<ContextReader, "get">,
): { readonly attemptId: string; readonly hookUrl: string } | undefined {
  const attemptId = createUlid();
  const hookUrl = getHookUrl(name, attemptId, ctx);
  return hookUrl === undefined ? undefined : { attemptId, hookUrl };
}

export function authHookToken(sessionId: string): string {
  return sessionInboxHookToken(sessionCommandHookToken(sessionId));
}

export const AuthorizationHookKey = new ContextKey<string>("eve.authorizationHook");
