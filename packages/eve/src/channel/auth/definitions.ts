import { createHash, createSecretKey, timingSafeEqual } from "node:crypto";
import { BlockList, isIP } from "node:net";
import {
  createRemoteJWKSet,
  decodeJwt,
  importJWK,
  importSPKI,
  jwtVerify,
  type JWTPayload,
} from "#compiled/jose/index.js";
import { z } from "#compiled/zod/index.js";
import { ANONYMOUS_SESSION_AUTH_CONTEXT } from "#channel/principal-identity.js";
import type { SessionAuthContext } from "#channel/types.js";
import {
  isEveDevEnvironment,
  isLocalDevelopmentServer,
} from "#internal/application/dev-environment.js";
import {
  isLocalMachineAddress,
  readTrustedDevelopmentPeer,
} from "#internal/nitro/dev-client-address.js";
import { createLogger } from "#internal/logging.js";
import {
  resolveVercelOidcCurrentProject,
  type CurrentVercelProject,
} from "#channel/auth/vercel-oidc-project.js";
import type { RuntimeSessionAuthAttributes } from "#shared/session-auth.js";
import { isVercelOidcIssuer } from "#shared/vercel-project.js";
import { EveError } from "#shared/eve-error.js";
import { isLoopbackHostname } from "#shared/network-address.js";

const vercelOidcLog = createLogger("auth.vercel-oidc");
const httpBasicLog = createLogger("auth.http-basic");
const STANDARD_CLAIMS = new Set(["aud", "exp", "iat", "iss", "jti", "nbf", "sub"]);
const discoverySchema = z
  .object({ issuer: z.string().optional(), jwks_uri: z.string().url() })
  .passthrough();
const discoveryCache = new Map<string, Promise<z.output<typeof discoverySchema>>>();
const jwksCache = new Map<string, ReturnType<typeof createRemoteJWKSet>>();
type ImportedKey = Awaited<ReturnType<typeof importJWK>> | Awaited<ReturnType<typeof importSPKI>>;
const ecdsaKeyCache = new Map<string, Promise<ImportedKey>>();

const sha256 = (value: string) =>
  createHash("sha256").update(value.normalize("NFC"), "utf8").digest();

const cachedAsync = <T>(cache: Map<string, Promise<T>>, key: string, load: () => Promise<T>) => {
  let pending = cache.get(key);
  if (!pending) {
    pending = load().catch((err) => {
      cache.delete(key);
      throw err;
    });
    cache.set(key, pending);
  }
  return pending;
};

/** Result returned by verifier helpers. */
export type VerifyResult =
  | { readonly ok: true; readonly sessionAuth: SessionAuthContext }
  | { readonly ok: false };

/** Credentials accepted by {@link verifyHttpBasic}. */
export interface HttpBasicCredentials {
  readonly username: string;
  readonly password: string;
}

const isHttpBasicStrategyConfigured = (strategy: {
  readonly username: string;
  readonly password: string;
}): boolean =>
  typeof strategy?.username === "string" &&
  strategy.username.trim().length > 0 &&
  typeof strategy?.password === "string" &&
  strategy.password.trim().length > 0;

/**
 * Verifies an HTTP Basic credential against the supplied username and password.
 * Both must be strings with non-whitespace content; an unconfigured credential
 * never authenticates.
 */
export function verifyHttpBasic(
  authorizationHeader: string | null,
  credentials: HttpBasicCredentials,
): VerifyResult {
  if (!authorizationHeader || !isHttpBasicStrategyConfigured(credentials)) return { ok: false };
  const encoded = /^Basic\s+(.+)$/i.exec(authorizationHeader)?.[1];
  if (!encoded) return { ok: false };
  let decoded: string;
  try {
    decoded = Buffer.from(encoded, "base64").toString("utf8");
  } catch {
    return { ok: false };
  }
  const sep = decoded.indexOf(":");
  if (
    sep === -1 ||
    !timingSafeEqual(sha256(decoded.slice(0, sep)), sha256(credentials.username)) ||
    !timingSafeEqual(sha256(decoded.slice(sep + 1)), sha256(credentials.password))
  ) {
    return { ok: false };
  }
  return {
    ok: true,
    sessionAuth: {
      attributes: Object.freeze({}),
      authenticator: "http-basic",
      principalId: credentials.username,
      principalType: "user",
    },
  };
}

interface BaseJwtVerifyConfig {
  readonly audiences: readonly string[];
  readonly issuer: string;
  /** Tolerance in seconds for `exp` and `nbf` claims. Defaults to 30. */
  readonly clockSkewSeconds?: number;
  /** `*`-wildcard patterns matched against the token `sub`. */
  readonly subjects?: readonly string[];
  /** Per-claim membership matcher. */
  readonly claims?: Readonly<Record<string, readonly string[]>>;
}

/** Configuration for {@link verifyJwtHmac}. */
export interface VerifyJwtHmacConfig extends BaseJwtVerifyConfig {
  readonly algorithm: "HS256" | "HS384" | "HS512";
  readonly secret: string;
}

/** Verifies a bearer JWT signed with an HMAC secret. */
export async function verifyJwtHmac(
  token: string | null,
  config: VerifyJwtHmacConfig,
): Promise<VerifyResult> {
  if (!token) return { ok: false };
  return await verifySignedJwt(
    token,
    createSecretKey(Buffer.from(config.secret, "utf8")),
    "jwt-hmac",
    config,
  );
}

/** Configuration for {@link verifyJwtEcdsa}. */
export interface VerifyJwtEcdsaConfig extends BaseJwtVerifyConfig {
  readonly algorithm: "ES256" | "ES384" | "ES512";
  /** PEM-encoded ECDSA public key. */
  readonly publicKey: string;
}

/** Verifies a bearer JWT signed with an ECDSA private key against the supplied PEM public key. */
export async function verifyJwtEcdsa(
  token: string | null,
  config: VerifyJwtEcdsaConfig,
): Promise<VerifyResult> {
  if (!token) return { ok: false };
  try {
    const key = await cachedAsync(ecdsaKeyCache, `${config.algorithm}:${config.publicKey}`, () => {
      const trimmed = config.publicKey.trim();
      return trimmed.startsWith("{")
        ? importJWK(JSON.parse(trimmed), config.algorithm)
        : importSPKI(trimmed, config.algorithm);
    });
    return await verifySignedJwt(token, key, "jwt-ecdsa", config);
  } catch {
    return { ok: false };
  }
}

async function verifySignedJwt(
  token: string,
  key: Parameters<typeof jwtVerify>[1],
  authenticator: "jwt-hmac" | "jwt-ecdsa",
  config: VerifyJwtHmacConfig | VerifyJwtEcdsaConfig,
): Promise<VerifyResult> {
  try {
    const { payload } = await jwtVerify(token, key, {
      algorithms: [config.algorithm],
      audience: [...config.audiences],
      clockTolerance: config.clockSkewSeconds ?? 30,
      issuer: config.issuer,
    });
    return typeof payload.sub === "string" && payload.sub && matchTokenClaims(payload, config)
      ? { ok: true, sessionAuth: jwtSessionAuth(authenticator, payload, "service") }
      : { ok: false };
  } catch {
    return { ok: false };
  }
}

/** Configuration for {@link verifyOidc}. */
export interface VerifyOidcConfig extends BaseJwtVerifyConfig {
  /** OIDC discovery URL. Defaults to `${issuer}/.well-known/openid-configuration`. */
  readonly discoveryUrl?: string;
}

/** Verifies a bearer OIDC token against an issuer's discovery URL. */
export async function verifyOidc(
  token: string | null,
  config: VerifyOidcConfig,
): Promise<VerifyResult> {
  if (!token) return { ok: false };
  const result = await authenticateOidc(token, {
    ...config,
    acceptCurrentVercelProject: false,
    discoveryUrl:
      config.discoveryUrl ?? `${config.issuer.replace(/\/$/, "")}/.well-known/openid-configuration`,
  });
  return result.kind === "authenticated"
    ? { ok: true, sessionAuth: result.sessionAuth }
    : { ok: false };
}

type OidcVerifyOutcome =
  | { readonly kind: "authenticated"; readonly sessionAuth: SessionAuthContext }
  | { readonly kind: "caller-not-allowed" | "not-authenticated" }
  | { readonly kind: "misconfigured"; readonly message: string };

/** @internal */
export async function authenticateOidc(
  token: string,
  config: VerifyOidcConfig & {
    readonly acceptCurrentVercelProject: boolean;
    readonly currentVercelProject?: CurrentVercelProject;
    readonly discoveryUrl: string;
  },
): Promise<OidcVerifyOutcome> {
  try {
    if (decodeJwt(token).iss !== config.issuer) return { kind: "not-authenticated" };
  } catch {
    return { kind: "not-authenticated" };
  }
  let remoteJwks: ReturnType<typeof createRemoteJWKSet>;
  try {
    const doc = await cachedAsync(discoveryCache, config.discoveryUrl, async () => {
      const res = await fetch(config.discoveryUrl, { headers: { accept: "application/json" } });
      if (!res.ok) throw new Error(`Discovery route returned HTTP ${res.status}.`);
      return discoverySchema.parse(await res.json());
    });
    remoteJwks = jwksCache.get(doc.jwks_uri) ?? createRemoteJWKSet(new URL(doc.jwks_uri));
    jwksCache.set(doc.jwks_uri, remoteJwks);
  } catch (error) {
    return {
      kind: "misconfigured",
      message: `Failed to load OIDC discovery metadata. ${error instanceof Error ? error.message : "Unknown discovery failure."}`,
    };
  }
  try {
    const { payload } = await jwtVerify(token, remoteJwks, {
      audience: [...config.audiences],
      clockTolerance: config.clockSkewSeconds ?? 30,
      issuer: config.issuer,
    });
    const isVercel = config.acceptCurrentVercelProject && isVercelOidcIssuer(config.issuer);
    const cur = config.currentVercelProject;
    const projectOk = Boolean(cur && payload.project_id === cur.projectId);
    const envOk = Boolean(cur?.environment && payload.environment === cur.environment);
    const ok = (sessionAuth: SessionAuthContext): OidcVerifyOutcome => ({
      kind: "authenticated",
      sessionAuth,
    });

    if (isVercel && payload.external_sub !== undefined) {
      if (
        typeof payload.external_sub !== "string" ||
        !payload.external_sub ||
        !projectOk ||
        !envOk
      ) {
        return { kind: "caller-not-allowed" };
      }
      return ok(
        jwtSessionAuth("oidc", payload, "user", "external_sub", ["external_iss", "connector_id"]),
      );
    }
    if (isVercel && payload.user_id !== undefined) {
      if (
        typeof payload.user_id !== "string" ||
        !payload.user_id ||
        payload.environment !== "development" ||
        !projectOk
      ) {
        return { kind: "caller-not-allowed" };
      }
      if (envOk) return ok(jwtSessionAuth("oidc", payload, "user", "user_id"));
    }
    if (typeof payload.sub !== "string" || !payload.sub) return { kind: "not-authenticated" };
    const isCurrentProject = isVercel && projectOk;
    if (!isCurrentProject && !matchTokenClaims(payload, config))
      return { kind: "caller-not-allowed" };
    return ok(jwtSessionAuth("oidc", payload, isCurrentProject && envOk ? "runtime" : "service"));
  } catch {
    return { kind: "not-authenticated" };
  }
}

function normalizeClaims(payload: JWTPayload): RuntimeSessionAuthAttributes {
  const out: Record<string, string | readonly string[]> = {};
  for (const [k, v] of Object.entries(payload)) {
    if (typeof v === "string") out[k] = v;
    else if (Array.isArray(v) && v.every((i) => typeof i === "string")) {
      out[k] = Object.freeze([...v]);
    }
  }
  return Object.freeze(out);
}

function matchTokenClaims(
  payload: JWTPayload,
  matchers: Pick<BaseJwtVerifyConfig, "claims" | "subjects">,
): boolean {
  if (matchers.subjects !== undefined) {
    const sub = typeof payload.sub === "string" ? payload.sub : null;
    if (sub === null || !matchers.subjects.some((p) => matchesWildcard(p, sub))) return false;
  }
  if (!matchers.claims) return true;
  const normalized = normalizeClaims(payload);
  return Object.entries(matchers.claims).every(([name, expected]) => {
    const val = normalized[name];
    return (
      val !== undefined &&
      (typeof val === "string" ? expected.includes(val) : val.some((v) => expected.includes(v)))
    );
  });
}

function jwtSessionAuth(
  authenticator: SessionAuthContext["authenticator"],
  payload: JWTPayload,
  principalType: SessionAuthContext["principalType"],
  subjectClaim = "sub",
  issuerClaims: readonly string[] = [],
): SessionAuthContext {
  const firstStr = (names: readonly string[]) =>
    names.map((n) => payload[n]).find((v): v is string => typeof v === "string" && v.length > 0);
  const issuer = firstStr([...issuerClaims, "iss"]);
  const subject = firstStr([subjectClaim]);
  if (!issuer || !subject) {
    throw new Error(
      `Expected verified JWT payloads to include string iss and ${subjectClaim} claims.`,
    );
  }
  const attributes = Object.freeze(
    Object.fromEntries(
      Object.entries(normalizeClaims(payload)).filter(([k]) => !STANDARD_CLAIMS.has(k)),
    ),
  );
  return {
    attributes,
    authenticator,
    issuer,
    principalId: `${issuer}:${subject}`,
    principalType,
    subject,
  };
}

/** @internal */
export const matchesWildcard = (pattern: string, value: string): boolean =>
  !pattern.includes("*")
    ? pattern === value
    : new RegExp(
        `^${pattern.replaceAll(/[.+?^${}()|[\]\\]/g, "\\$&").replaceAll("*", ".*")}$`,
      ).test(value);

/** Extracts the bearer token from an `Authorization: Bearer <token>` header. */
export const extractBearerToken = (authorizationHeader: string | null): string | null =>
  authorizationHeader ? /^Bearer\s+(.+)$/i.exec(authorizationHeader)?.[1]?.trim() || null : null;

/** Parsed IP allowlist for repeated checks. */
export interface IpAllowList {
  readonly blockList: BlockList;
  readonly entries: readonly string[];
}

/** Parses exact IP addresses or CIDR blocks into a reusable {@link IpAllowList}. */
export function createIpAllowList(entries: readonly string[]): IpAllowList {
  const blockList = new BlockList();
  for (const rawEntry of entries) {
    const entry = rawEntry.trim();
    if (!entry) throw new Error("Expected every network.ipAllowList entry to be non-empty.");
    if (entry.includes("*")) {
      throw new Error(`Expected "${entry}" to use exact IP or CIDR syntax instead of "*".`);
    }
    const slash = entry.indexOf("/");
    const { addr, family } = parseIp(slash === -1 ? entry : entry.slice(0, slash));
    if (slash === -1) {
      blockList.addAddress(addr, family);
      continue;
    }
    const prefix = Number.parseInt(entry.slice(slash + 1), 10);
    if (!Number.isInteger(prefix) || prefix < 0 || prefix > (family === "ipv4" ? 32 : 128)) {
      throw new Error(`Expected "${entry}" to use a valid ${family} CIDR prefix length.`);
    }
    blockList.addSubnet(addr, prefix, family);
  }
  return { blockList, entries: [...entries] };
}

/** Returns whether `ip` is permitted by `allowList`. */
export function isIpAllowed(ip: string | null, allowList: IpAllowList): boolean {
  if (ip === null) return false;
  const { addr, family } = parseIp(ip);
  return allowList.blockList.check(addr, family);
}

function parseIp(value: string): { readonly addr: string; readonly family: "ipv4" | "ipv6" } {
  const trimmed = value.trim().replace(/^\[(.*)\]$/, "$1");
  const percent = trimmed.indexOf("%");
  let addr = percent === -1 ? trimmed : trimmed.slice(0, percent);
  if (addr.startsWith("::ffff:") && isIP(addr.slice(7)) === 4) addr = addr.slice(7);
  const kind = isIP(addr);
  if (kind === 4 || kind === 6) return { addr, family: kind === 4 ? "ipv4" : "ipv6" };
  throw new Error(`Expected "${addr}" to be a valid IP address.`);
}

/** Options for {@link HttpError}. */
export interface HttpErrorOptions {
  /** Machine-readable `code` in the JSON body. Defaults to `"request_rejected"`. */
  readonly code?: string;
  /** Human-readable `error` in the JSON body. Defaults to `"The request was rejected."`. */
  readonly message?: string;
  /** Extra response headers, such as `retry-after`. */
  readonly headers?: ConstructorParameters<typeof Headers>[0];
}

/** Error that rejects a channel request with a chosen HTTP status and JSON body. */
export class HttpError extends EveError {
  static override readonly errorName: string = "HttpError";
  /** HTTP status of {@link HttpError.response}, from `400` to `599`. */
  readonly status: number;
  readonly #headers: Headers;
  constructor(status: number, opts: HttpErrorOptions = {}) {
    super(opts.code ?? "request_rejected", opts.message ?? "The request was rejected.");
    if (!Number.isInteger(status) || status < 400 || status > 599) {
      throw new RangeError(`HttpError status must be an integer from 400 to 599, got ${status}.`);
    }
    this.status = status;
    this.#headers = new Headers(opts.headers);
    this.#headers.set("cache-control", "no-store");
  }
  /** A new response for this error on every read. */
  get response(): Response {
    return Response.json(
      { code: this.code, error: this.message, ok: false },
      { headers: new Headers(this.#headers), status: this.status },
    );
  }
}

/** Options for {@link TooManyRequestsError}. */
export interface TooManyRequestsErrorOptions extends Omit<HttpErrorOptions, "headers"> {
  /** Seconds until the caller may retry, rounded up into `retry-after`. Must be finite. */
  readonly retryAfter?: number;
}

/** {@link HttpError} with status `429` and code `"rate_limited"`. */
export class TooManyRequestsError extends HttpError {
  static override readonly errorName = "TooManyRequestsError";
  constructor(opts: TooManyRequestsErrorOptions = {}) {
    if (opts.retryAfter !== undefined && !Number.isFinite(opts.retryAfter)) {
      throw new RangeError(
        `TooManyRequestsError retryAfter must be a finite number, got ${opts.retryAfter}.`,
      );
    }
    super(429, {
      code: opts.code ?? "rate_limited",
      message: opts.message ?? "Too many requests. Try again later.",
      headers:
        opts.retryAfter === undefined
          ? undefined
          : { "retry-after": String(Math.max(0, Math.ceil(opts.retryAfter))) },
    });
  }
}

/** One challenge entry attached to the `www-authenticate` header on a failure response. */
export interface UnauthorizedChallenge {
  readonly scheme: "Basic" | "Bearer";
  readonly parameters?: Readonly<Record<string, string>>;
}

/** Options accepted by {@link createUnauthorizedResponse}. */
export interface UnauthorizedResponseOptions {
  /** HTTP status code. Defaults to `401`. */
  readonly status?: 401 | 403;
  /** Machine-readable error code returned in the JSON body. */
  readonly code?: string;
  /** Human-readable error message returned in the JSON body. */
  readonly message?: string;
  /** Optional `www-authenticate` challenge entries. */
  readonly challenges?: readonly UnauthorizedChallenge[];
}

/** Builds a JSON auth failure response with `cache-control: no-store` and `www-authenticate` headers. */
export function createUnauthorizedResponse(opts: UnauthorizedResponseOptions = {}): Response {
  const { status, ...rest } = opts;
  return (status === 403 ? new ForbiddenError(rest) : new UnauthenticatedError(rest)).response;
}

const formatChallenge = (c: UnauthorizedChallenge): string => {
  const entries = c.parameters ? Object.entries(c.parameters) : [];
  return entries.length === 0
    ? c.scheme
    : `${c.scheme} ${entries.map(([k, v]) => `${k}="${escapeAuthChallengeParameter(v)}"`).join(", ")}`;
};

/** @internal */
export const escapeAuthChallengeParameter = (value: string): string =>
  value.replaceAll("\\", "\\\\").replaceAll('"', '\\"');

function isValidOAuthIdentifierUrl(value: string): boolean {
  const url = URL.parse(value);
  return (
    url !== null &&
    (url.protocol === "https:" || (url.protocol === "http:" && isLoopbackHostname(url.hostname))) &&
    !url.username &&
    !url.password &&
    !url.search &&
    !url.hash
  );
}

/** Options accepted by auth error classes. */
export type AuthErrorOptions = Omit<UnauthorizedResponseOptions, "status">;

/** {@link HttpError} that rejects a route with a 401 response and its `www-authenticate` challenges. */
export class UnauthenticatedError extends HttpError {
  static override readonly errorName = "UnauthenticatedError";
  constructor(opts: AuthErrorOptions = {}) {
    super(401, {
      code: opts.code ?? "unauthorized",
      message: opts.message ?? "Authorization is required for this route.",
      headers: opts.challenges?.map((c) => ["www-authenticate", formatChallenge(c)]),
    });
  }
}

/** {@link HttpError} that rejects a route with a 403 response and its `www-authenticate` challenges. */
export class ForbiddenError extends HttpError {
  static override readonly errorName = "ForbiddenError";
  constructor(opts: AuthErrorOptions = {}) {
    super(403, {
      code: opts.code ?? "forbidden",
      message: opts.message ?? "Forbidden.",
      headers: opts.challenges?.map((c) => ["www-authenticate", formatChallenge(c)]),
    });
  }
}

/** Verified identity returned by a shared HTTP authenticator. */
export type AuthResult = SessionAuthContext;

/** Route auth callback returning a {@link SessionAuthContext} to accept or `null`/`undefined` to skip. */
export type AuthFn<TEvent = Request, TResult extends AuthResult = AuthResult> = (
  event: TEvent,
) => TResult | null | undefined | Promise<TResult | null | undefined>;

/** OAuth protected-resource metadata attached to an inbound auth policy. */
export type OAuthResourceOptions = {
  readonly metadataPath?: string;
  readonly resource?: string;
  readonly scopes?: readonly string[];
} & (
  | { readonly authorizationServers?: never; readonly issuer: string }
  | { readonly authorizationServers: readonly string[]; readonly issuer?: never }
);

const OAUTH_RESOURCE_SYMBOL = Symbol.for("eve.channels.auth.oauthResource");
const AUTH_CHALLENGES_SYMBOL = Symbol.for("eve.channels.auth.challenges");
const LOCAL_DEV_AUTH_SYMBOL = Symbol.for("eve.channels.auth.localDev");

/** An {@link AuthFn} decorated with OAuth protected-resource discovery metadata. */
export type OAuthResourceAuth = AuthFn<Request> & {
  readonly [OAUTH_RESOURCE_SYMBOL]: OAuthResourceOptions;
};

const toAuthList = <TResult extends AuthResult>(
  auth: AuthFn<Request, TResult> | readonly AuthFn<Request, TResult>[],
): readonly AuthFn<Request, TResult>[] =>
  Array.isArray(auth)
    ? (auth as readonly AuthFn<Request, TResult>[])
    : [auth as AuthFn<Request, TResult>];

async function resolveAuthList<TResult extends AuthResult>(
  list: readonly AuthFn<Request, TResult>[],
  request: Request,
): Promise<TResult | null> {
  for (const fn of list) {
    const result = await fn(request);
    if (result) return result;
  }
  return null;
}

/** Adds OAuth protected-resource metadata to an existing inbound auth policy. */
export function oauthResource(
  auth: AuthFn<Request> | readonly AuthFn<Request>[],
  options: OAuthResourceOptions,
): OAuthResourceAuth {
  const servers = options.issuer !== undefined ? [options.issuer] : options.authorizationServers;
  if (servers.length === 0 || servers.some((v) => !isValidOAuthIdentifierUrl(v))) {
    throw new Error(
      "oauthResource requires at least one HTTPS authorization server URL (HTTP is allowed only on loopback).",
    );
  }
  if (options.resource !== undefined && !isValidOAuthIdentifierUrl(options.resource)) {
    throw new Error(
      "oauthResource resource must be an HTTPS URL without credentials, query, or fragment (HTTP is allowed only on loopback).",
    );
  }
  if (options.metadataPath !== undefined) {
    const p = options.metadataPath;
    const url =
      p.startsWith("/") && !p.startsWith("//") ? URL.parse(p, "https://eve.invalid") : null;
    if (!url || url.origin !== "https://eve.invalid" || url.search || url.hash) {
      throw new Error(
        "oauthResource metadataPath must be an absolute path without a host, query, or fragment.",
      );
    }
  }
  const list = toAuthList(auth);
  const declared = collectDeclaredChallenges(list);
  const wrapped = withAuthChallenges(
    (request) => resolveAuthList(list, request),
    declared.length > 0 ? declared : [{ scheme: "Bearer" }],
  ) as OAuthResourceAuth;
  return Object.defineProperty(wrapped, OAUTH_RESOURCE_SYMBOL, {
    enumerable: false,
    value: options,
  });
}

/** @internal */
export const readOAuthResourceOptions = (
  auth: AuthFn<Request> | readonly AuthFn<Request>[],
): OAuthResourceOptions | undefined =>
  Array.isArray(auth) ? undefined : (auth as Partial<OAuthResourceAuth>)[OAUTH_RESOURCE_SYMBOL];

/** Attaches declared `www-authenticate` challenges to an {@link AuthFn}. */
export function withAuthChallenges<TEvent, TResult extends AuthResult = AuthResult>(
  fn: AuthFn<TEvent, TResult>,
  challenges: readonly UnauthorizedChallenge[],
): AuthFn<TEvent, TResult> {
  const wrapped: AuthFn<TEvent, TResult> = (event) => fn(event);
  return Object.defineProperty(wrapped, AUTH_CHALLENGES_SYMBOL, { value: challenges });
}

function collectDeclaredChallenges(
  list: readonly AuthFn<Request>[],
): readonly UnauthorizedChallenge[] {
  const seen = new Set<string>();
  const challenges: UnauthorizedChallenge[] = [];
  for (const fn of list) {
    const declared = (
      fn as Partial<Record<typeof AUTH_CHALLENGES_SYMBOL, readonly UnauthorizedChallenge[]>>
    )[AUTH_CHALLENGES_SYMBOL];
    for (const challenge of declared ?? []) {
      const rendered = formatChallenge(challenge);
      if (seen.has(rendered)) continue;
      seen.add(rendered);
      challenges.push(challenge);
    }
  }
  return challenges;
}

/** Walks an `AuthFn` (or array) in order against `request`, returning the first match or a 401/HttpError response. */
export async function routeAuth<TResult extends AuthResult = AuthResult>(
  request: Request,
  auth: AuthFn<Request, TResult> | readonly AuthFn<Request, TResult>[],
): Promise<TResult | Response> {
  const list = toAuthList(auth);
  try {
    const matched = await resolveAuthList(list, request);
    if (matched) return matched;
  } catch (error) {
    if (HttpError.is(error)) return error.response;
    throw error;
  }
  const declared = collectDeclaredChallenges(list);
  const authHeader = request.headers.get("authorization");
  const isBearerReq = authHeader !== null && /^Bearer(?:\s|$)/i.test(authHeader.trim());
  const challenges =
    declared.length === 0
      ? [{ scheme: "Bearer" } satisfies UnauthorizedChallenge]
      : isBearerReq && declared.some((c) => c.scheme === "Bearer")
        ? declared.map((c) =>
            c.scheme !== "Bearer" || c.parameters?.error !== undefined
              ? c
              : { ...c, parameters: { ...c.parameters, error: "invalid_token" } },
          )
        : declared;
  return createUnauthorizedResponse({ challenges });
}

/** Returns an {@link AuthFn} that fails with 401 in production until replaced with real auth. */
export const placeholderAuth = (): AuthFn<Request> => () => {
  if (process.env.VERCEL_ENV !== "production") return null;
  throw new UnauthenticatedError({
    code: "eve_production_auth_not_configured",
    message:
      "Production auth is not configured. Replace placeholderAuth() in agent/channels/eve.ts with your app's auth provider.",
  });
};

/** Returns an {@link AuthFn} that accepts any request as an anonymous principal. */
export const none =
  <TEvent = unknown>(): AuthFn<TEvent> =>
  () =>
    ANONYMOUS_SESSION_AUTH_CONTEXT;

/** @internal */
export const declaredAuthChallenges = (
  auth: AuthFn<Request> | readonly AuthFn<Request>[],
): readonly UnauthorizedChallenge[] => collectDeclaredChallenges(toAuthList(auth));

const LOCAL_DEV_SESSION_AUTH_CONTEXT: SessionAuthContext = {
  attributes: {},
  authenticator: "local-dev",
  principalId: "local-dev",
  principalType: "local-dev",
};

/** Returns an {@link AuthFn} that authenticates a `local-dev` principal on local development servers. */
export function localDev(): AuthFn<Request> {
  const authenticate: AuthFn<Request> = (request) => {
    const origin = request.headers.get("origin");
    const originHost = origin === null ? null : URL.parse(origin)?.hostname;
    const ok =
      isLocalDevelopmentServer() &&
      readTrustedDevelopmentPeer(request.headers) !== "remote" &&
      isLocalMachineAddress(new URL(request.url).hostname) &&
      (originHost === null || (originHost !== undefined && isLocalMachineAddress(originHost)));
    return ok ? LOCAL_DEV_SESSION_AUTH_CONTEXT : null;
  };
  Object.defineProperty(authenticate, LOCAL_DEV_AUTH_SYMBOL, { value: true });
  return authenticate;
}

/** @internal */
export const isLocalDevAuth = (fn: AuthFn<never>): boolean =>
  (fn as Partial<Record<typeof LOCAL_DEV_AUTH_SYMBOL, true>>)[LOCAL_DEV_AUTH_SYMBOL] === true;

/** Options for verifying a Vercel OIDC token with {@link verifyVercelOidc}. */
export interface VerifyVercelOidcOptions {
  /** Explicit current-project binding; defaults to `VERCEL_PROJECT_ID` and `VERCEL_TARGET_ENV`/`VERCEL_ENV`. */
  readonly currentVercelProject?: { readonly environment?: string; readonly projectId: string };
  /** Optional `sub` wildcard patterns granting access to tokens from other Vercel projects. */
  readonly subjects?: readonly string[];
}

/** Verifies a bearer JWT minted by Vercel OIDC. */
export async function verifyVercelOidc(
  token: string | null,
  opts: VerifyVercelOidcOptions = {},
): Promise<VerifyResult> {
  const reject = (message: string, data?: Record<string, unknown>): VerifyResult => {
    vercelOidcLog.debug(message, data);
    return { ok: false };
  };
  if (!token) return { ok: false };
  let issuer: string;
  let audiences: readonly string[];
  try {
    const payload = decodeJwt(token);
    if (typeof payload.iss !== "string" || !payload.iss) {
      return reject("Rejected token that failed to decode as a JWT.");
    }
    issuer = payload.iss;
    audiences =
      typeof payload.aud === "string"
        ? [payload.aud]
        : Array.isArray(payload.aud)
          ? payload.aud.filter((v): v is string => typeof v === "string")
          : [];
  } catch {
    return reject("Rejected token that failed to decode as a JWT.");
  }
  if (!isVercelOidcIssuer(issuer)) {
    return reject("Rejected token whose issuer is not a Vercel OIDC issuer.", { issuer });
  }
  if (audiences.length === 0) return reject("Rejected token with no audience claim.", { issuer });
  if (!audiences.some((a) => a.startsWith("https://vercel.com/"))) {
    return reject("Rejected token whose audience is not a Vercel audience.", { audiences, issuer });
  }
  const projectId = process.env.VERCEL_PROJECT_ID?.trim();
  const env = process.env.VERCEL_TARGET_ENV?.trim() || process.env.VERCEL_ENV?.trim();
  const currentVercelProject =
    opts.currentVercelProject ??
    (projectId ? (env ? { environment: env, projectId } : { projectId }) : undefined);
  const result = await authenticateOidc(token, {
    acceptCurrentVercelProject: true,
    audiences,
    currentVercelProject,
    discoveryUrl: `${issuer.replace(/\/$/, "")}/.well-known/openid-configuration`,
    issuer,
    subjects: opts.subjects ?? [],
  });
  if (result.kind === "authenticated") {
    vercelOidcLog.debug("Accepted Vercel OIDC token.", {
      issuer,
      principalType: result.sessionAuth.principalType,
      subject: result.sessionAuth.subject,
    });
    return { ok: true, sessionAuth: result.sessionAuth };
  }
  return reject("Rejected Vercel OIDC token after verification.", {
    audiences,
    issuer,
    reason: result.kind,
    subjectsConfigured: (opts.subjects ?? []).length > 0,
    detail: result.kind === "misconfigured" ? result.message : undefined,
  });
}

/** Allowed values for {@link VercelSubjectInput.environment}. */
export type VercelSubjectEnvironment = "production" | "preview" | "development" | "*";

/** Input shape accepted by {@link vercelSubject}. */
export interface VercelSubjectInput {
  /** Vercel team slug embedded in `sub` (not `VERCEL_TEAM_ID`). */
  readonly teamSlug: string;
  /** Vercel project name embedded in `sub` (not `VERCEL_PROJECT_ID`). */
  readonly projectName: string;
  /** Vercel deployment environment, or `"*"`. Defaults to `"production"`. */
  readonly environment?: VercelSubjectEnvironment;
}

/** Builds a Vercel OIDC `sub` matcher pattern from a typed input. */
export function vercelSubject(input: VercelSubjectInput): string {
  for (const [field, value] of [
    ["teamSlug", input.teamSlug],
    ["projectName", input.projectName],
  ] as const) {
    if (!value) throw new Error(`vercelSubject: ${field} must be a non-empty string.`);
    if (value.includes("*") || value.includes(":")) {
      throw new Error(
        `vercelSubject: ${field} ${JSON.stringify(value)} may not contain ${value.includes(":") ? "':'" : "'*'"}. Hand-write the subject string when wildcards are intentional.`,
      );
    }
  }
  const env = input.environment ?? "production";
  if (env !== "production" && env !== "preview" && env !== "development" && env !== "*") {
    throw new Error(
      `vercelSubject: invalid environment ${JSON.stringify(env)}; expected "production", "preview", "development", or "*".`,
    );
  }
  return `owner:${input.teamSlug}:project:${input.projectName}:environment:${env}`;
}

/** Verification options for the Vercel OIDC route authenticator. */
export type VercelOidcOptions = VerifyVercelOidcOptions;

/** Returns an HTTP route auth callback backed by Vercel OIDC. */
export function vercelOidc(opts: VercelOidcOptions = {}): AuthFn<Request> {
  if (opts.subjects?.some((entry: unknown) => typeof entry !== "string")) {
    throw new TypeError(
      'vercelOidc: every subjects entry must be a string. For entries such as { subject, allowToolStubs: true }, use eveVercelOidc from "eve/channels/eve".',
    );
  }
  return bearerAuth(async (token, request) => {
    const env = process.env.VERCEL_ENV;
    const isLocalDevOidc =
      env === "development" || (env !== "preview" && env !== "production" && isEveDevEnvironment());
    const currentVercelProject =
      opts.currentVercelProject ??
      (token !== null && isLocalDevOidc
        ? await resolveVercelOidcCurrentProject(request)
        : undefined);
    return await verifyVercelOidc(
      token,
      currentVercelProject === undefined ? opts : { ...opts, currentVercelProject },
    );
  });
}

/** Options accepted by {@link httpBasic}. */
export interface HttpBasicAuthOptions {
  /** Optional `realm` parameter advertised on `WWW-Authenticate: Basic`. Defaults to `"eve"`. */
  readonly realm?: string;
}

/** Returns an {@link AuthFn} that verifies HTTP Basic credentials. */
export const httpBasic = (
  credentials: HttpBasicCredentials,
  options?: HttpBasicAuthOptions,
): AuthFn<Request> => {
  let reportedMisconfiguration = false;
  return withAuthChallenges(
    (req) => {
      if (!isHttpBasicStrategyConfigured(credentials)) {
        if (!reportedMisconfiguration) {
          reportedMisconfiguration = true;
          httpBasicLog.error(
            "httpBasic is misconfigured: set both username and password to strings with non-whitespace content. HTTP Basic authentication is disabled until both are configured.",
          );
        }
        return null;
      }
      const r = verifyHttpBasic(req.headers.get("authorization"), credentials);
      return r.ok ? r.sessionAuth : null;
    },
    [{ parameters: { realm: options?.realm ?? "eve", charset: "UTF-8" }, scheme: "Basic" }],
  );
};

const bearerAuth = (
  verify: (token: string | null, request: Request) => Promise<VerifyResult>,
): AuthFn<Request> =>
  withAuthChallenges(
    async (req) => {
      const r = await verify(extractBearerToken(req.headers.get("authorization")), req);
      return r.ok ? r.sessionAuth : null;
    },
    [{ scheme: "Bearer" }],
  );

/** Returns an {@link AuthFn} that verifies an HMAC-signed bearer JWT. */
export const jwtHmac = (config: VerifyJwtHmacConfig): AuthFn<Request> =>
  bearerAuth((token) => verifyJwtHmac(token, config));

/** Returns an {@link AuthFn} that verifies an ECDSA-signed bearer JWT. */
export const jwtEcdsa = (config: VerifyJwtEcdsaConfig): AuthFn<Request> =>
  bearerAuth((token) => verifyJwtEcdsa(token, config));

/** Returns an {@link AuthFn} that verifies an OIDC bearer token. */
export const oidc = (config: VerifyOidcConfig): AuthFn<Request> =>
  bearerAuth((token) => verifyOidc(token, config));
