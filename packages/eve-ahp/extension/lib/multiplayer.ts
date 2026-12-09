import type { URI } from "@microsoft/agent-host-protocol";

import type { AuthResult } from "eve/channels/auth";

/**
 * The server-derived identity of one AHP connection. Every field comes from the
 * verified `AuthResult`, never from client input.
 */
export interface AhpPrincipal {
  readonly id: string;
  readonly kind: string;
  readonly handle?: string;
  readonly displayName?: string;
  readonly avatar?: string;
  readonly via?: string;
}

/** Optional presentation overrides applied on top of {@link AhpPrincipal} fields read from auth attributes. */
export type AhpPrincipalProfile = Partial<
  Pick<AhpPrincipal, "handle" | "displayName" | "avatar" | "via">
>;

/** Input for the optional multi-player policy that narrows who may answer a pending interaction. */
export interface AhpAllowedPrincipalsInput {
  readonly principal: AhpPrincipal;
  readonly interactionId: string;
  readonly chat: URI;
  readonly turnId?: string;
}

/** Returns the principal IDs allowed to answer an interaction, or `undefined` for the default policy. */
export type AhpAllowedPrincipalsPolicy = (
  input: AhpAllowedPrincipalsInput,
) => readonly string[] | undefined;

/** One live presence entry on a session channel, keyed by the connection that published it. */
export interface AhpPresenceEntry {
  readonly principal: AhpPrincipal;
  readonly state: "viewing" | "typing";
  readonly clientId: string;
  readonly chat?: URI;
}

/** Per-principal UI state for a session: read/archived flags, per-chat read watermarks, and drafts. */
export interface AhpUserState extends Record<string, unknown> {
  isRead?: boolean;
  isArchived?: boolean;
  readWatermarks?: Record<URI, number | string>;
  drafts?: Record<URI, string>;
}

export const MULTIPLAYER_META = "x-multiplayer";
export const AUTHOR_META = "x-author";
export const ACTOR_META = "x-actor";
export const ALLOWED_PRINCIPALS_META = "x-allowedPrincipals";

export const USER_STATE_PREFIX = "x-user-state:/";

export function userStateUri(sessionId: string): URI {
  return `${USER_STATE_PREFIX}${sessionId}`;
}

export function parseUserStateUri(uri: URI): string | undefined {
  return uri.startsWith(USER_STATE_PREFIX) && uri.length > USER_STATE_PREFIX.length
    ? uri.slice(USER_STATE_PREFIX.length)
    : undefined;
}

export function principalKeyOf(auth: AuthResult): string {
  if (auth.principalType === "anonymous" || auth.principalId.length === 0) {
    return "anonymous";
  }
  return JSON.stringify([
    auth.authenticator,
    auth.issuer ?? null,
    auth.subject ?? null,
    auth.principalType,
    auth.principalId,
  ]);
}

function attributeOf(auth: AuthResult, key: string): string | undefined {
  const value = auth.attributes[key];
  if (typeof value === "string" && value.length > 0) return value;
  if (Array.isArray(value) && value.length > 0) return value[0];
  return undefined;
}

export function principalOf(auth: AuthResult | null, profile?: AhpPrincipalProfile): AhpPrincipal {
  if (auth === null || auth.principalType === "anonymous" || auth.principalId.length === 0) {
    return {
      id: "anonymous",
      kind: auth?.principalType ?? "anonymous",
      ...(profile?.handle !== undefined && { handle: profile.handle }),
      ...(profile?.displayName !== undefined && { displayName: profile.displayName }),
      ...(profile?.avatar !== undefined && { avatar: profile.avatar }),
      ...(profile?.via !== undefined && { via: profile.via }),
    };
  }
  const handle = profile?.handle ?? attributeOf(auth, "handle");
  const displayName = profile?.displayName ?? attributeOf(auth, "displayName");
  const avatar = profile?.avatar ?? attributeOf(auth, "avatar");
  const via = profile?.via ?? attributeOf(auth, "via");
  return {
    id: auth.principalId,
    kind: auth.principalType,
    ...(handle !== undefined && { handle }),
    ...(displayName !== undefined && { displayName }),
    ...(avatar !== undefined && { avatar }),
    ...(via !== undefined && { via }),
  };
}

export function withMeta<T extends object>(
  value: T,
  meta: Record<string, unknown> | undefined,
): T & { readonly _meta?: Record<string, unknown> } {
  if (meta === undefined) return value;
  return { ...value, _meta: meta };
}

export function allowedMeta(
  allowed: readonly string[] | undefined,
): Record<string, unknown> | undefined {
  return allowed === undefined || allowed.length === 0
    ? undefined
    : { [ALLOWED_PRINCIPALS_META]: allowed };
}

export function authorMeta(
  principal: AhpPrincipal | undefined,
): Record<string, unknown> | undefined {
  return principal === undefined ? undefined : { [AUTHOR_META]: principal };
}
