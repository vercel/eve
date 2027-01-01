import {
  directSessionSignInHookToken,
  parseDirectSessionSignInHookToken,
} from "#execution/callback-hook-tokens.js";
import type { AlsContext } from "#context/container.js";
import { ContextKey, type ContextReader } from "#context/key.js";
import { SessionIdKey } from "#context/keys.js";
import { createBrowserCallbackUrl } from "#execution/workflow-callback-url.js";
import {
  CallbackBaseUrlKey,
  PendingAuthorizationResultKey,
  type AuthorizationResult,
} from "#harness/authorization.js";
import {
  createEveConnectionCallbackRoutePath,
  parseEveConnectionCallbackRoutePath,
} from "#protocol/routes.js";
import type { SessionEvent } from "#protocol/session-event.js";
import { interactionOwner } from "#protocol/session-projection/selectors.js";
import type { SessionView } from "#protocol/session-projection/tables.js";
import { createUlid } from "#shared/ulid.js";

export { CallbackBaseUrlKey };

const SIGN_IN_CALLBACK_SECRET_BYTES = 24;

export interface RecordSignInCallbackSecretInput {
  readonly attemptId: string;
  readonly connectionName: string;
  readonly secret: string;
  readonly sessionId: string;
}

export type RecordSignInCallbackSecret = (input: RecordSignInCallbackSecretInput) => Promise<void>;

export const RecordSignInCallbackSecretKey = new ContextKey<RecordSignInCallbackSecret>(
  "eve.recordSignInCallbackSecret",
  { persistence: "virtual" },
);

export interface RevokeSignInCallbackSecretInput {
  readonly secret: string;
  readonly sessionId: string;
}

export type RevokeSignInCallbackSecret = (input: RevokeSignInCallbackSecretInput) => Promise<void>;

export const RevokeSignInCallbackSecretKey = new ContextKey<RevokeSignInCallbackSecret>(
  "eve.revokeSignInCallbackSecret",
  { persistence: "virtual" },
);

export function parseSignInCallbackSecret(
  callbackUrl: string,
): RevokeSignInCallbackSecretInput | undefined {
  if (!URL.canParse(callbackUrl)) return undefined;
  const parsed = parseEveConnectionCallbackRoutePath(new URL(callbackUrl).pathname);
  return parsed === undefined ? undefined : parseDirectSessionSignInHookToken(parsed.token);
}

export function signInCallbackUrlsForEvents(
  view: SessionView,
  events: readonly SessionEvent[],
): readonly string[] {
  const urls: string[] = [];
  let sessionEnded = false;
  let settledTurnIds: Set<string> | undefined;
  for (const event of events) {
    if (event.type === "interaction.settled") {
      const url = view.interactions[event.data.interactionId]?.request.signIn?.callbackUrl;
      if (url !== undefined) urls.push(url);
    } else if (event.type === "session.ended") {
      sessionEnded = true;
    } else if (event.type === "turn.settled") {
      settledTurnIds ??= new Set();
      settledTurnIds.add(event.data.turnId);
    }
  }
  if (sessionEnded || settledTurnIds !== undefined) {
    for (const row of Object.values(view.interactions)) {
      if (row.status !== "open" || row.request.signIn?.callbackUrl === undefined) continue;
      if (
        sessionEnded ||
        (settledTurnIds !== undefined &&
          settledTurnIds.has(interactionOwner(view, row).turnId ?? ""))
      ) {
        urls.push(row.request.signIn.callbackUrl);
      }
    }
  }
  return urls;
}

export function signInCallbackSecretsForUrls(
  urls: Iterable<string | undefined>,
): readonly RevokeSignInCallbackSecretInput[] {
  const seen = new Set<string>();
  const secrets: RevokeSignInCallbackSecretInput[] = [];
  for (const url of urls) {
    if (url === undefined) continue;
    const parsed = parseSignInCallbackSecret(url);
    if (parsed === undefined) continue;
    const key = `${parsed.sessionId}\0${parsed.secret}`;
    if (seen.has(key)) continue;
    seen.add(key);
    secrets.push(parsed);
  }
  return secrets;
}

export function createSignInCallbackSecret(): string {
  const webCrypto = globalThis.crypto;
  if (typeof webCrypto?.getRandomValues !== "function") {
    throw new Error(
      "Cannot mint an authorization callback secret: globalThis.crypto.getRandomValues is unavailable.",
    );
  }
  const bytes = new Uint8Array(SIGN_IN_CALLBACK_SECRET_BYTES);
  webCrypto.getRandomValues(bytes);
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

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
  secret?: string,
): string | undefined {
  const sessionId = ctx.get(SessionIdKey);
  const baseUrl = ctx.get(CallbackBaseUrlKey);
  const token =
    ctx.get(AuthorizationHookKey) ??
    (sessionId
      ? directSessionSignInHookToken(sessionId, secret ?? createSignInCallbackSecret())
      : undefined);
  if (!token || !baseUrl) return undefined;
  return createBrowserCallbackUrl(
    baseUrl,
    createEveConnectionCallbackRoutePath(name, attemptId, token),
  );
}

export async function createAuthorizationAttempt(
  name: string,
  ctx: Pick<ContextReader, "get">,
): Promise<{ readonly attemptId: string; readonly hookUrl: string } | undefined> {
  const attemptId = createUlid();
  const baseUrl = ctx.get(CallbackBaseUrlKey);
  if (!baseUrl) return undefined;
  const explicitToken = ctx.get(AuthorizationHookKey);
  if (explicitToken !== undefined) {
    return {
      attemptId,
      hookUrl: createBrowserCallbackUrl(
        baseUrl,
        createEveConnectionCallbackRoutePath(name, attemptId, explicitToken),
      ),
    };
  }
  const sessionId = ctx.get(SessionIdKey);
  if (!sessionId) return undefined;
  const secret = createSignInCallbackSecret();
  const record = ctx.get(RecordSignInCallbackSecretKey);
  if (record !== undefined) {
    await record({ attemptId, connectionName: name, secret, sessionId });
  }
  const hookUrl = createBrowserCallbackUrl(
    baseUrl,
    createEveConnectionCallbackRoutePath(
      name,
      attemptId,
      directSessionSignInHookToken(sessionId, secret),
    ),
  );
  return { attemptId, hookUrl };
}

export const AuthorizationHookKey = new ContextKey<string>("eve.authorizationHook", {
  persistence: "virtual",
});
