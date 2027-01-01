import { ContextKey, type ContextReader } from "#context/key.js";
import type { SessionAuthContext } from "#context/keys.js";
import type { ConnectionAuthorizationChallenge } from "#shared/connection-errors.js";
import type { AuthorizationCallback, ConnectionPrincipal } from "#shared/connection-types.js";
import { isNonEmptyString, isPlainRecord } from "#shared/guards.js";
import { parseJsonValue, type JsonValue } from "#shared/json.js";

const AUTHORIZATION_PENDING_BRAND = "__eveAuthorizationPending" as const;

const AUTHORIZATION_SIGNAL: unique symbol = /*#__PURE__*/ Symbol.for("eve.authorizationSignal");

export interface AuthorizationChallenge {
  readonly attemptId?: string;
  readonly candidateId?: string;
  readonly grant?: string;
  readonly instanceId?: string;
  readonly name: string;
  readonly challenge: ConnectionAuthorizationChallenge;
  readonly hookUrl: string;
  readonly principal?: ConnectionPrincipal;
  readonly principalId?: string;
  readonly requester?: SessionAuthContext;
  readonly resume?: JsonValue;
}

export interface AuthorizationSignal {
  readonly [AUTHORIZATION_SIGNAL]: true;
  readonly challenges: readonly AuthorizationChallenge[];
}

export interface AuthorizationPendingModelOutput {
  readonly [AUTHORIZATION_PENDING_BRAND]: true;
  readonly connections: readonly string[];
}

export type AuthorizationCallbackSource = "external" | "internal";

export interface AuthorizationResult {
  readonly attemptId?: string;
  readonly instanceId?: string;
  readonly resume?: JsonValue;
  readonly callback: AuthorizationCallback;
  readonly hookUrl: string;
  readonly principal?: ConnectionPrincipal;
  readonly source?: AuthorizationCallbackSource;
}

export function requestAuthorization(
  challenges: readonly AuthorizationChallenge[],
): AuthorizationSignal {
  return { [AUTHORIZATION_SIGNAL]: true, challenges };
}

export function getAuthorizationResult(
  ctx: ContextReader,
  name?: string,
): AuthorizationResult | undefined {
  const results = ctx.get(PendingAuthorizationResultKey);
  if (!results || results.length === 0) return undefined;
  if (name === undefined) return results[0];
  return results.find((r) => r.name === name);
}

export function getAuthorizationResults(
  ctx: ContextReader | undefined,
): readonly NamedAuthorizationResult[] {
  return ctx?.get(PendingAuthorizationResultKey) ?? [];
}

export function isAuthorizationSignal(value: unknown): value is AuthorizationSignal {
  if (typeof value !== "object" || value === null) return false;
  return (value as { readonly [AUTHORIZATION_SIGNAL]?: unknown })[AUTHORIZATION_SIGNAL] === true;
}

export function isAuthorizationPendingModelOutput(
  value: unknown,
): value is AuthorizationPendingModelOutput {
  if (typeof value !== "object" || value === null) return false;
  return (value as Record<string, unknown>)[AUTHORIZATION_PENDING_BRAND] === true;
}

export function authorizationPendingAsJsonObject(input: {
  readonly connections: readonly string[];
}): AuthorizationPendingModelOutput {
  return {
    [AUTHORIZATION_PENDING_BRAND]: true,
    connections: [...input.connections],
  };
}

export function modelFacingAuthorizationOutput(
  signal: AuthorizationSignal,
): AuthorizationPendingModelOutput {
  return authorizationPendingAsJsonObject({
    connections: signal.challenges.map((entry) => entry.name),
  });
}

export function authorizationPendingModelText(connections: readonly string[]): string {
  if (connections.length === 0) {
    return "Authorization required. Waiting for the user to sign in.";
  }
  if (connections.length === 1) {
    return `Authorization required for ${connections[0]}. Waiting for the user to sign in.`;
  }
  return `Authorization required for ${connections.join(", ")}. Waiting for the user to sign in.`;
}

export interface NamedAuthorizationResult extends AuthorizationResult {
  readonly name: string;
}

function parseAuthorizationCallback(value: unknown): AuthorizationCallback | undefined {
  if (!isPlainRecord(value) || !isNonEmptyString(value.method) || !isPlainRecord(value.params)) {
    return undefined;
  }
  if (value.body !== undefined && typeof value.body !== "string") return undefined;
  const params: Record<string, string> = {};
  for (const [key, entry] of Object.entries(value.params)) {
    if (key === "__proto__" || typeof entry !== "string") return undefined;
    params[key] = entry;
  }
  return {
    ...(value.body !== undefined && { body: value.body }),
    method: value.method,
    params,
  };
}

function parseConnectionPrincipal(value: unknown): ConnectionPrincipal | undefined {
  if (!isPlainRecord(value)) return undefined;
  if (value.type === "app") return { type: "app" };
  if (value.type !== "user" || !isNonEmptyString(value.id)) return undefined;
  if (value.issuer !== undefined && typeof value.issuer !== "string") return undefined;
  let attributes: Record<string, string | readonly string[]> | undefined;
  if (value.attributes !== undefined) {
    if (!isPlainRecord(value.attributes)) return undefined;
    attributes = {};
    for (const [key, entry] of Object.entries(value.attributes)) {
      if (key === "__proto__") return undefined;
      if (typeof entry === "string") {
        attributes[key] = entry;
      } else if (Array.isArray(entry) && entry.every((item) => typeof item === "string")) {
        attributes[key] = [...entry];
      } else {
        return undefined;
      }
    }
  }
  return {
    ...(attributes !== undefined && { attributes }),
    id: value.id,
    ...(value.issuer !== undefined && { issuer: value.issuer }),
    type: "user",
  };
}

function parseNamedAuthorizationResult(value: unknown): NamedAuthorizationResult | undefined {
  if (
    !isPlainRecord(value) ||
    !isNonEmptyString(value.name) ||
    !isNonEmptyString(value.attemptId) ||
    !isNonEmptyString(value.hookUrl)
  ) {
    return undefined;
  }
  if (value.instanceId !== undefined && !isNonEmptyString(value.instanceId)) return undefined;
  const callback = parseAuthorizationCallback(value.callback);
  if (callback === undefined) return undefined;
  let principal: ConnectionPrincipal | undefined;
  if (value.principal !== undefined) {
    principal = parseConnectionPrincipal(value.principal);
    if (principal === undefined) return undefined;
  }
  let resume: JsonValue | undefined;
  if (value.resume !== undefined) {
    try {
      resume = parseJsonValue(value.resume);
    } catch {
      return undefined;
    }
  }
  let source: AuthorizationCallbackSource | undefined;
  if (value.source !== undefined) {
    if (value.source !== "external" && value.source !== "internal") return undefined;
    source = value.source;
  }
  return {
    attemptId: value.attemptId,
    callback,
    hookUrl: value.hookUrl,
    ...(value.instanceId !== undefined && { instanceId: value.instanceId }),
    name: value.name,
    ...(principal !== undefined && { principal }),
    ...(resume !== undefined && { resume }),
    ...(source !== undefined && { source }),
  };
}

function parsePendingAuthorizationResults(data: unknown): readonly NamedAuthorizationResult[] {
  if (!Array.isArray(data)) return [];
  const byAttempt = new Map<string, NamedAuthorizationResult>();
  for (const item of data) {
    const parsed = parseNamedAuthorizationResult(item);
    if (parsed !== undefined && parsed.attemptId !== undefined) {
      byAttempt.set(parsed.attemptId, parsed);
    }
  }
  return [...byAttempt.values()];
}

export function mergePendingAuthorizationResults(
  existing: readonly NamedAuthorizationResult[] | undefined,
  incoming: readonly NamedAuthorizationResult[],
): readonly NamedAuthorizationResult[] {
  if (existing === undefined || existing.length === 0) return incoming;
  if (incoming.length === 0) return existing;
  const byKey = new Map<string, NamedAuthorizationResult>();
  for (const entry of existing) {
    byKey.set(entry.attemptId ?? entry.name, entry);
  }
  for (const entry of incoming) {
    byKey.set(entry.attemptId ?? entry.name, entry);
  }
  return [...byKey.values()];
}

export const PendingAuthorizationResultKey = new ContextKey<readonly NamedAuthorizationResult[]>(
  "eve.pendingAuthorizationResult",
  {
    codec: {
      deserialize: (data) => parsePendingAuthorizationResults(data),
      serialize: (value) => value,
    },
    persistence: "durable",
  },
);

export type SignInCompleted = (result: AuthorizationResult, failure?: Error) => Promise<void>;

export const SignInCompletedKey = new ContextKey<SignInCompleted>("eve.signInCompleted", {
  persistence: "virtual",
});

export const CallbackBaseUrlKey = new ContextKey<string>("eve.callbackBaseUrl", {
  persistence: "virtual",
});
