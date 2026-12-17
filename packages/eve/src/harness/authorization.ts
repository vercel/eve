import { ContextKey, type ContextReader } from "#context/key.js";
import type { SessionAuthContext } from "#context/keys.js";
import type { ConnectionAuthorizationChallenge } from "#shared/connection-errors.js";
import type { AuthorizationCallback, ConnectionPrincipal } from "#shared/connection-types.js";
import type { JsonValue } from "#shared/json.js";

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

export interface AuthorizationResult {
  readonly attemptId?: string;
  readonly instanceId?: string;
  readonly resume?: JsonValue;
  readonly callback: AuthorizationCallback;
  readonly hookUrl: string;
  readonly principal?: ConnectionPrincipal;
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

export const PendingAuthorizationResultKey = /*#__PURE__*/ new ContextKey<
  readonly NamedAuthorizationResult[]
>("eve.pendingAuthorizationResult");

export type SignInCompleted = (result: AuthorizationResult, failure?: Error) => Promise<void>;

export const SignInCompletedKey = /*#__PURE__*/ new ContextKey<SignInCompleted>(
  "eve.signInCompleted",
);

export const CallbackBaseUrlKey = /*#__PURE__*/ new ContextKey<string>("eve.callbackBaseUrl");
