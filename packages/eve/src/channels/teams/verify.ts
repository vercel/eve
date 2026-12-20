import { importJWK, jwtVerify } from "#compiled/jose/index.js";

import { createLogger } from "#context/logging.js";
import { readVerifiedWebhookBody } from "#channel/webhook-verify.js";
import { resolveTeamsAppId, type TeamsAppId, type TeamsFetch } from "#channels/teams/api.js";
import { isObject } from "#shared/guards.js";

export interface TeamsJwtPayload {
  iss?: string;
  sub?: string;
  aud?: string | readonly string[];
  jti?: string;
  nbf?: number;
  exp?: number;
  iat?: number;
  [propName: string]: unknown;
}

const log = createLogger("teams.verify");

const DEFAULT_BOT_CONNECTOR_OPENID_METADATA_URL =
  "https://login.botframework.com/v1/.well-known/openidconfiguration";
const BOT_CONNECTOR_ISSUER = "https://api.botframework.com";
const BOT_CONNECTOR_ALGORITHM = "RS256";
const JWKS_CACHE_TTL_MS = 60 * 60 * 1_000;
const JWKS_REFRESH_COOLDOWN_MS = 30_000;

interface JwksCacheEntry {
  fetchedAtMs: number;
  inFlight?: Promise<readonly Record<string, unknown>[]>;
  keys?: readonly Record<string, unknown>[];
  refreshedAtMs?: number;
}

const jwksCacheByFetch = new WeakMap<TeamsFetch, Map<string, JwksCacheEntry>>();

/**
 * Caller-supplied inbound webhook verifier. Replaces Bot Connector JWT
 * verification when a trusted integration authenticates forwarded requests
 * before they reach eve.
 *
 * Return a falsy value to reject the request (verification throws), a string
 * to accept and use that string as the verified body, or any other truthy
 * value to accept and keep the original request body.
 */
export type TeamsWebhookVerifier = (request: Request, body: string) => unknown | Promise<unknown>;

export interface TeamsVerifyOptions {
  readonly appId?: TeamsAppId;
  readonly fetch?: TeamsFetch;
  readonly jwksUrl?: string;
  readonly maxSkewSeconds?: number;
  readonly openIdMetadataUrl?: string;
  readonly webhookVerifier?: TeamsWebhookVerifier;
}

export interface TeamsJwtVerifyOptions {
  readonly appId?: TeamsAppId;
  readonly fetch?: TeamsFetch;
  readonly jwksUrl?: string;
  readonly maxSkewSeconds?: number;
  readonly openIdMetadataUrl?: string;
}

export interface VerifiedTeamsRequest {
  readonly body: string;
  readonly serviceUrl?: string;
}

export async function verifyTeamsRequest(
  request: Request,
  options: TeamsVerifyOptions,
): Promise<VerifiedTeamsRequest> {
  const { body, verified } = await readVerifiedWebhookBody(
    request,
    options.webhookVerifier,
    "teamsChannel: inbound webhook verifier rejected the request.",
  );
  if (verified) return { body };

  const authorization = request.headers.get("authorization") ?? "";
  const token = readBearerToken(authorization);
  if (!token) {
    throw new Error("teamsChannel: inbound request missing bearer token.");
  }

  const claims = await verifyTeamsJwt(token, options);
  if (typeof claims.serviceurl !== "string") {
    throw new Error("teamsChannel: verified token is missing its service URL claim.");
  }
  return { body, serviceUrl: claims.serviceurl };
}

export async function verifyTeamsJwt(
  token: string,
  options: TeamsJwtVerifyOptions,
): Promise<TeamsJwtPayload> {
  const appId = await resolveTeamsAppId(options.appId);
  const apiFetch = options.fetch ?? fetch;

  const result = await jwtVerify(
    token,
    async (protectedHeader: Record<string, unknown>) => {
      const keys = await loadCachedJwks(options, apiFetch);
      const match = findJwk(keys, protectedHeader);
      if (match !== undefined) return importJWK(match, BOT_CONNECTOR_ALGORITHM);
      const refreshed = await loadCachedJwks(options, apiFetch, { forceRefresh: true });
      return importJWK(selectJwk(refreshed, protectedHeader), BOT_CONNECTOR_ALGORITHM);
    },
    {
      algorithms: [BOT_CONNECTOR_ALGORITHM],
      audience: appId,
      clockTolerance: options.maxSkewSeconds ?? 60 * 5,
      issuer: BOT_CONNECTOR_ISSUER,
    },
  );

  return result.payload;
}

function readBearerToken(authorization: string): string | null {
  const [scheme, token] = authorization.split(/\s+/, 2);
  if (scheme?.toLowerCase() !== "bearer" || !token) return null;
  return token;
}

async function loadCachedJwks(
  options: TeamsJwtVerifyOptions,
  apiFetch: TeamsFetch,
  refresh?: { readonly forceRefresh?: boolean },
): Promise<readonly Record<string, unknown>[]> {
  const cacheKey =
    options.jwksUrl ?? options.openIdMetadataUrl ?? DEFAULT_BOT_CONNECTOR_OPENID_METADATA_URL;
  let cache = jwksCacheByFetch.get(apiFetch);
  if (cache === undefined) {
    cache = new Map();
    jwksCacheByFetch.set(apiFetch, cache);
  }

  let entry = cache.get(cacheKey);
  const now = Date.now();
  const isFresh =
    entry?.keys !== undefined &&
    now - entry.fetchedAtMs >= 0 &&
    now - entry.fetchedAtMs < JWKS_CACHE_TTL_MS;

  if (refresh?.forceRefresh !== true && isFresh) {
    return entry!.keys!;
  }

  if (
    refresh?.forceRefresh === true &&
    entry?.keys !== undefined &&
    entry.refreshedAtMs !== undefined &&
    now - entry.refreshedAtMs >= 0 &&
    now - entry.refreshedAtMs < JWKS_REFRESH_COOLDOWN_MS
  ) {
    return entry.keys;
  }

  if (entry?.inFlight !== undefined) {
    return await entry.inFlight;
  }

  if (entry === undefined) {
    entry = { fetchedAtMs: 0 };
    cache.set(cacheKey, entry);
  }
  const target = entry;
  const pending = loadJwks(options, apiFetch)
    .then((keys) => {
      const completedAt = Date.now();
      target.keys = keys;
      target.fetchedAtMs = completedAt;
      if (refresh?.forceRefresh === true) target.refreshedAtMs = completedAt;
      return keys;
    })
    .finally(() => {
      if (target.inFlight === pending) target.inFlight = undefined;
    });
  target.inFlight = pending;
  return await pending;
}

async function loadJwks(
  options: TeamsJwtVerifyOptions,
  apiFetch: TeamsFetch,
): Promise<readonly Record<string, unknown>[]> {
  const jwksUrl = options.jwksUrl ?? (await loadJwksUrl(options, apiFetch));
  const response = await apiFetch(jwksUrl, { headers: { accept: "application/json" } });
  if (!response.ok) {
    throw new Error(`Teams JWKS route returned HTTP ${response.status}.`);
  }
  const body = (await response.json()) as unknown;
  if (!isObject(body) || !Array.isArray(body.keys)) {
    throw new Error("Teams JWKS response is malformed.");
  }
  return body.keys.filter(isObject);
}

async function loadJwksUrl(options: TeamsJwtVerifyOptions, apiFetch: TeamsFetch): Promise<string> {
  const metadataUrl = options.openIdMetadataUrl ?? DEFAULT_BOT_CONNECTOR_OPENID_METADATA_URL;
  const response = await apiFetch(metadataUrl, { headers: { accept: "application/json" } });
  if (!response.ok) {
    throw new Error(`Teams OpenID metadata route returned HTTP ${response.status}.`);
  }
  const body = (await response.json()) as unknown;
  if (!isObject(body) || typeof body.jwks_uri !== "string") {
    throw new Error("Teams OpenID metadata response is missing jwks_uri.");
  }
  return body.jwks_uri;
}

function findJwk(
  keys: readonly Record<string, unknown>[],
  header: Record<string, unknown>,
): Record<string, unknown> | undefined {
  const kid = typeof header.kid === "string" ? header.kid : undefined;
  const x5t = typeof header.x5t === "string" ? header.x5t : undefined;

  return (
    keys.find(
      (key) => (kid !== undefined && key.kid === kid) || (x5t !== undefined && key.x5t === x5t),
    ) ?? (keys.length === 1 && kid === undefined && x5t === undefined ? keys[0] : undefined)
  );
}

function selectJwk(
  keys: readonly Record<string, unknown>[],
  header: Record<string, unknown>,
): Record<string, unknown> {
  const kid = typeof header.kid === "string" ? header.kid : undefined;
  const x5t = typeof header.x5t === "string" ? header.x5t : undefined;

  const selected = findJwk(keys, header) ?? (keys.length === 1 ? keys[0] : undefined);
  if (selected === undefined) {
    log.debug("Teams JWT key not found", { kid, x5t });
    throw new Error("teamsChannel: inbound JWT key was not found in JWKS.");
  }
  return selected;
}
