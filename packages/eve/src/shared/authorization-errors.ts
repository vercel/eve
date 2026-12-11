import type { SessionAuthContext } from "#shared/session-types.js";
import type { ConnectionAuthorizationFailedError } from "#shared/connection-errors.js";
import type {
  AuthorizationDefinition,
  ConnectionAuthorizationContext,
} from "#shared/connection-types.js";

export interface ScopedAuthorization {
  readonly boundResponder?: SessionAuthContext;
  readonly instanceId?: string;
  readonly scope: string;
  readonly authorization: Readonly<AuthorizationDefinition>;
  readonly connection: ConnectionAuthorizationContext;
  readonly tokenCacheIdentity?: object;
}

export class ScopedAuthorizationRequiredError extends Error {
  readonly scoped: ScopedAuthorization;
  readonly justAuthorized: boolean;

  constructor(scoped: ScopedAuthorization, justAuthorized: boolean, cause?: unknown) {
    super("Authorization required.", { cause });
    this.name = "ScopedAuthorizationRequiredError";
    this.scoped = scoped;
    this.justAuthorized = justAuthorized;
  }
}

export function isScopedAuthorizationRequiredError(
  error: unknown,
): error is ScopedAuthorizationRequiredError {
  return error instanceof Error && error.name === "ScopedAuthorizationRequiredError";
}

/**
 * Type guard for {@link ConnectionAuthorizationFailedError}.
 *
 * Uses `err.name` rather than `instanceof` because user code and
 * framework internals can end up with different class identities
 * after bundling (dual-instance hazard in Nitro output).
 */
export function isConnectionAuthorizationFailedError(
  err: unknown,
): err is ConnectionAuthorizationFailedError {
  return err instanceof Error && err.name === "ConnectionAuthorizationFailedError";
}
