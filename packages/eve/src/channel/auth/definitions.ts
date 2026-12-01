import { decodeJwt } from "#compiled/jose/index.js";

import { ANONYMOUS_SESSION_AUTH_CONTEXT } from "#channel/principal-identity.js";
import type { SessionAuthContext } from "#channel/types.js";
import { isLocalDevelopmentServer } from "#internal/application/dev-environment.js";
import {
  isLocalMachineAddress,
  readTrustedDevelopmentPeer,
} from "#internal/nitro/dev-client-address.js";
import { createLogger } from "#internal/logging.js";
import {
  authenticateHttpBasicStrategy,
  isHttpBasicStrategyConfigured,
} from "#channel/auth/http-basic.js";
import { authenticateJwtEcdsaStrategy } from "#channel/auth/jwt-ecdsa.js";
import { authenticateJwtHmacStrategy } from "#channel/auth/jwt-hmac.js";
import { authenticateOidcStrategy } from "#channel/auth/oidc.js";
import {
  createRuntimeSessionAuthContext,
  type ResolvedJwtEcdsaAuthStrategy,
  type ResolvedJwtHmacAuthStrategy,
  type ResolvedOidcAuthStrategy,
  type RouteStrategyAuthenticationResult,
} from "#channel/auth/types.js";
import { processPlatformNow } from "#platform/process.js";
import {
  createRuntimeIpAllowList,
  isRuntimeIpAllowed,
  type RuntimeIpAllowList,
} from "#channel/ip-allow-list.js";
import { HttpError } from "#channel/http-error.js";
import { isLoopbackHostname } from "#shared/network-address.js";

const vercelOidcLog = createLogger("auth.vercel-oidc");
const httpBasicLog = createLogger("auth.http-basic");

/**
 * Result returned by the verifier helpers below. On success, `sessionAuth`
 * is a fully-constructed {@link SessionAuthContext}; on failure no detail is
 * returned so routes do not leak which credential check failed.
 */
export type VerifyResult =
  | { readonly ok: true; readonly sessionAuth: SessionAuthContext }
  | { readonly ok: false };

/**
 * Credentials accepted by {@link verifyHttpBasic}.
 */
export interface HttpBasicCredentials {
  readonly username: string;
  readonly password: string;
}

/**
 * Verifies an HTTP Basic credential against the supplied username and
 * password. Returns `{ ok: true, sessionAuth }` on success or `{ ok: false }`
 * on a missing or mismatched credential or invalid configuration. Both values
 * must be strings with non-whitespace content and are compared with constant-time
 * hash equality after Unicode NFC normalization, matching the
 * `charset="UTF-8"` challenge advertised by {@link httpBasic}.
 */
export function verifyHttpBasic(
  authorizationHeader: string | null,
  credentials: HttpBasicCredentials,
): VerifyResult {
  if (authorizationHeader === null || credentials === null || credentials === undefined) {
    return { ok: false };
  }

  const result = authenticateHttpBasicStrategy({
    authorization: authorizationHeader,
    strategy: {
      kind: "http-basic",
      password: credentials.password,
      username: credentials.username,
    },
  });

  if (result.kind !== "authenticated") {
    return { ok: false };
  }

  return {
    ok: true,
    sessionAuth: createRuntimeSessionAuthContext(result.principal),
  };
}

/**
 * Configuration for {@link verifyJwtHmac}. Optional fields have defaults so
 * adapters can omit unused matchers. `secret` is read by the adapter from its
 * secret store (e.g. `process.env`) and passed in directly.
 */
export interface VerifyJwtHmacConfig {
  readonly algorithm: "HS256" | "HS384" | "HS512";
  readonly audiences: readonly string[];
  readonly issuer: string;
  readonly secret: string;
  /**
   * Tolerance in seconds for the `exp` and `nbf` claims. Defaults to 30.
   */
  readonly clockSkewSeconds?: number;
  /**
   * AWS IAM-style `*`-wildcard patterns matched against the token `sub`.
   * When supplied, the token is rejected unless one matches.
   */
  readonly subjects?: readonly string[];
  /**
   * Per-claim membership matcher: each named claim must contain at least one
   * of the listed values, or the token is rejected.
   */
  readonly claims?: Readonly<Record<string, readonly string[]>>;
}

/**
 * Verifies a bearer JWT signed with an HMAC secret. Pass the token without
 * the `Bearer ` prefix (see {@link extractBearerToken}). Returns
 * `{ ok: true, sessionAuth }` on success or `{ ok: false }` when verification
 * fails or the token's claims don't match the supplied matchers.
 */
export async function verifyJwtHmac(
  token: string | null,
  config: VerifyJwtHmacConfig,
): Promise<VerifyResult> {
  if (token === null || token.length === 0) {
    return { ok: false };
  }

  const strategy: ResolvedJwtHmacAuthStrategy = {
    algorithm: config.algorithm,
    audiences: [...config.audiences],
    clockSkewSeconds: config.clockSkewSeconds ?? 30,
    issuer: config.issuer,
    kind: "jwt-hmac",
    secret: config.secret,
    claims: config.claims,
    subjects: config.subjects,
  };

  const result = await authenticateJwtHmacStrategy({ strategy, token });
  if (result.kind !== "authenticated") {
    return { ok: false };
  }

  return {
    ok: true,
    sessionAuth: createRuntimeSessionAuthContext(result.principal),
  };
}

/**
 * Configuration for {@link verifyJwtEcdsa}.
 */
export interface VerifyJwtEcdsaConfig {
  readonly algorithm: "ES256" | "ES384" | "ES512";
  readonly audiences: readonly string[];
  readonly issuer: string;
  /**
   * PEM-encoded ECDSA public key (`-----BEGIN PUBLIC KEY-----` ...).
   */
  readonly publicKey: string;
  /**
   * Tolerance in seconds for the `exp` and `nbf` claims. Defaults to 30.
   */
  readonly clockSkewSeconds?: number;
  /**
   * AWS IAM-style `*`-wildcard patterns matched against the token `sub`.
   * When supplied, the token is rejected unless one matches.
   */
  readonly subjects?: readonly string[];
  /**
   * Per-claim membership matcher: each named claim must contain at least one
   * of the listed values, or the token is rejected.
   */
  readonly claims?: Readonly<Record<string, readonly string[]>>;
}

/**
 * Verifies a bearer JWT signed with an ECDSA private key against the supplied
 * PEM public key. Pass the token without the `Bearer ` prefix (see
 * {@link extractBearerToken}). Returns `{ ok: true, sessionAuth }` on success
 * or `{ ok: false }` when verification fails or the token's claims do not
 * match the configured `subjects`/`claims`.
 */
export async function verifyJwtEcdsa(
  token: string | null,
  config: VerifyJwtEcdsaConfig,
): Promise<VerifyResult> {
  if (token === null || token.length === 0) {
    return { ok: false };
  }

  const strategy: ResolvedJwtEcdsaAuthStrategy = {
    algorithm: config.algorithm,
    audiences: [...config.audiences],
    clockSkewSeconds: config.clockSkewSeconds ?? 30,
    issuer: config.issuer,
    kind: "jwt-ecdsa",
    publicKey: config.publicKey,
    claims: config.claims,
    subjects: config.subjects,
  };

  const result = await authenticateJwtEcdsaStrategy({ strategy, token });
  if (result.kind !== "authenticated") {
    return { ok: false };
  }

  return {
    ok: true,
    sessionAuth: createRuntimeSessionAuthContext(result.principal),
  };
}

/**
 * Configuration for {@link verifyOidc}.
 */
export interface VerifyOidcConfig {
  readonly audiences: readonly string[];
  readonly issuer: string;
  /**
   * OIDC discovery URL. Defaults to
   * `${issuer}/.well-known/openid-configuration` (any trailing slash on
   * `issuer` is stripped first).
   */
  readonly discoveryUrl?: string;
  /**
   * Tolerance in seconds for the `exp` and `nbf` claims. Defaults to 30.
   */
  readonly clockSkewSeconds?: number;
  /**
   * AWS IAM-style `*`-wildcard patterns matched against the token `sub`.
   * When supplied, the token is rejected unless one matches.
   */
  readonly subjects?: readonly string[];
  /**
   * Per-claim membership matcher: each named claim must contain at least one
   * of the listed values, or the token is rejected.
   */
  readonly claims?: Readonly<Record<string, readonly string[]>>;
}

/**
 * Verifies a bearer OIDC token against an issuer's discovery URL. Pass the
 * token without the `Bearer ` prefix (see {@link extractBearerToken}). The
 * token must satisfy the configured `subjects`/`claims` matchers; on success
 * the principal is tagged `principalType: "service"`. Unlike
 * {@link verifyVercelOidc}, this never grants the Vercel current-project
 * bypass. Returns `{ ok: false }` on failed verification or matchers.
 */
export async function verifyOidc(
  token: string | null,
  config: VerifyOidcConfig,
): Promise<VerifyResult> {
  const result = await runOidcVerification(token, {
    ...config,
    acceptCurrentVercelProject: false,
    currentVercelProject: undefined,
  });
  return result.kind === "authenticated"
    ? { ok: true, sessionAuth: createRuntimeSessionAuthContext(result.principal) }
    : { ok: false };
}

export async function runOidcVerification(
  token: string | null,
  config: VerifyOidcConfig & {
    readonly acceptCurrentVercelProject: boolean;
    readonly currentVercelProject: ResolvedOidcAuthStrategy["currentVercelProject"] | undefined;
  },
): Promise<RouteStrategyAuthenticationResult> {
  if (token === null || token.length === 0) {
    return { kind: "not-authenticated" };
  }

  const baseStrategy = {
    acceptCurrentVercelProject: config.acceptCurrentVercelProject,
    audiences: [...config.audiences],
    clockSkewSeconds: config.clockSkewSeconds ?? 30,
    discoveryUrl:
      config.discoveryUrl ?? `${config.issuer.replace(/\/$/, "")}/.well-known/openid-configuration`,
    issuer: config.issuer,
    kind: "oidc",
    claims: config.claims,
    subjects: config.subjects,
  } satisfies ResolvedOidcAuthStrategy;
  const strategy =
    config.currentVercelProject === undefined
      ? baseStrategy
      : { ...baseStrategy, currentVercelProject: config.currentVercelProject };

  return await authenticateOidcStrategy({ strategy, token });
}

/**
 * Extracts the bearer token from an `Authorization: Bearer <token>` header.
 * Returns `null` if the header is missing, the scheme isn't `Bearer`, or the
 * value after `Bearer ` is empty.
 */
export function extractBearerToken(authorizationHeader: string | null): string | null {
  if (authorizationHeader === null) {
    return null;
  }
  const match = /^Bearer\s+(.+)$/i.exec(authorizationHeader);
  const value = match?.[1]?.trim();
  return value === undefined || value.length === 0 ? null : value;
}

/**
 * Parsed IP allowlist for repeated checks. Construct once at module load,
 * then call {@link isIpAllowed} per request.
 */
export type IpAllowList = RuntimeIpAllowList;

/**
 * Parses exact IP addresses or CIDR blocks into a reusable
 * {@link IpAllowList}. Entries are trimmed; throws on an empty entry, a `*`
 * wildcard (use exact IP/CIDR syntax), or an invalid address or CIDR prefix.
 */
export function createIpAllowList(entries: readonly string[]): IpAllowList {
  return createRuntimeIpAllowList(entries);
}

/**
 * Returns whether `ip` is permitted by `allowList`. `null` always returns
 * `false`. Adapters that need to allow unknown IPs should not call this.
 */
export function isIpAllowed(ip: string | null, allowList: IpAllowList): boolean {
  if (ip === null) {
    return false;
  }
  return isRuntimeIpAllowed(ip, allowList);
}

/**
 * One challenge entry attached to the `www-authenticate` header on a failure
 * response. For a Basic+Bearer prompt, pass both:
 * `[{ scheme: "Basic", parameters: { realm: "agent" } }, { scheme: "Bearer" }]`
 */
export interface UnauthorizedChallenge {
  readonly scheme: "Basic" | "Bearer";
  readonly parameters?: Readonly<Record<string, string>>;
}

/**
 * Options accepted by {@link createUnauthorizedResponse}.
 */
export interface UnauthorizedResponseOptions {
  /**
   * HTTP status code. Defaults to `401`. Use `403` for "authenticated but
   * not allowed" outcomes.
   */
  readonly status?: 401 | 403;
  /**
   * Machine-readable error code returned in the JSON body. Defaults to
   * `"unauthorized"` (401) or `"forbidden"` (403).
   */
  readonly code?: string;
  /**
   * Human-readable error message returned in the JSON body. Defaults to a
   * generic prompt.
   */
  readonly message?: string;
  /**
   * Optional `www-authenticate` challenge entries.
   */
  readonly challenges?: readonly UnauthorizedChallenge[];
}

/**
 * Builds a JSON failure response shaped like the framework's other auth
 * failures: `cache-control: no-store`, one `www-authenticate` header per
 * challenge, and a `{ ok: false, code, error }` body.
 */
export function createUnauthorizedResponse(opts: UnauthorizedResponseOptions = {}): Response {
  const { status, ...rest } = opts;
  return (status === 403 ? new ForbiddenError(rest) : new UnauthenticatedError(rest)).response;
}

function challengeHeaders(challenges: readonly UnauthorizedChallenge[] = []): Headers {
  const headers = new Headers();
  for (const challenge of challenges) {
    headers.append("www-authenticate", formatChallenge(challenge));
  }
  return headers;
}

function formatChallenge(challenge: UnauthorizedChallenge): string {
  if (challenge.parameters === undefined || Object.keys(challenge.parameters).length === 0) {
    return challenge.scheme;
  }
  const renderedParameters = Object.entries(challenge.parameters)
    .map(([key, value]) => `${key}="${escapeAuthChallengeParameter(value)}"`)
    .join(", ");
  return `${challenge.scheme} ${renderedParameters}`;
}

/** @internal */
export function escapeAuthChallengeParameter(value: string): string {
  return value.replaceAll("\\", "\\\\").replaceAll('"', '\\"');
}

function isValidOAuthIdentifierUrl(value: string): boolean {
  try {
    const url = new URL(value);
    const secureTransport =
      url.protocol === "https:" || (url.protocol === "http:" && isLoopbackHostname(url.hostname));
    return (
      secureTransport &&
      url.username.length === 0 &&
      url.password.length === 0 &&
      url.search.length === 0 &&
      url.hash.length === 0
    );
  } catch {
    return false;
  }
}

function isValidMetadataPath(value: string): boolean {
  if (!value.startsWith("/") || value.startsWith("//")) return false;
  const url = new URL(value, "https://eve.invalid");
  return url.origin === "https://eve.invalid" && url.search.length === 0 && url.hash.length === 0;
}

/**
 * Options accepted by auth error classes. The class chooses the HTTP status.
 */
export type AuthErrorOptions = Omit<UnauthorizedResponseOptions, "status">;

/**
 * {@link HttpError} that rejects a route with a structured 401 response and its
 * `www-authenticate` challenges.
 */
export class UnauthenticatedError extends HttpError {
  static override readonly errorName = "UnauthenticatedError";

  constructor(opts: AuthErrorOptions = {}) {
    super(401, {
      code: opts.code ?? "unauthorized",
      message: opts.message ?? "Authorization is required for this route.",
      headers: challengeHeaders(opts.challenges),
    });
  }
}

/**
 * {@link HttpError} that rejects a route with a structured 403 response and its
 * `www-authenticate` challenges.
 */
export class ForbiddenError extends HttpError {
  static override readonly errorName = "ForbiddenError";

  constructor(opts: AuthErrorOptions = {}) {
    super(403, {
      code: opts.code ?? "forbidden",
      message: opts.message ?? "Forbidden.",
      headers: challengeHeaders(opts.challenges),
    });
  }
}

/** Verified identity returned by a shared HTTP authenticator. */
export type AuthResult = SessionAuthContext;

/**
 * Route auth callback. Returned value semantics inside {@link routeAuth}:
 *
 * - A {@link SessionAuthContext} accepts the request and halts the walk.
 * - `null` or `undefined` skips to the next entry.
 *
 * If every entry skips (including the empty `[]` case), the walker returns a
 * 401. To reject with a specific response, throw an
 * {@link UnauthenticatedError} or {@link ForbiddenError}. To accept anonymous
 * traffic, include {@link none} as the final entry.
 */
export type AuthFn<TEvent = Request, TResult extends AuthResult = AuthResult> = (
  event: TEvent,
) => TResult | null | undefined | Promise<TResult | null | undefined>;

/**
 * OAuth protected-resource metadata attached to an inbound auth policy.
 * `issuer` is shorthand for a single authorization server.
 */
export type OAuthResourceOptions = {
  readonly metadataPath?: string;
  readonly resource?: string;
  readonly scopes?: readonly string[];
} & (
  | {
      readonly authorizationServers?: never;
      readonly issuer: string;
    }
  | {
      readonly authorizationServers: readonly string[];
      readonly issuer?: never;
    }
);

const OAUTH_RESOURCE_SYMBOL = Symbol.for("eve.channels.auth.oauthResource");

/**
 * An ordinary route authenticator decorated with OAuth protected-resource
 * discovery metadata.
 */
export type OAuthResourceAuth = AuthFn<Request> & {
  readonly [OAUTH_RESOURCE_SYMBOL]: OAuthResourceOptions;
};

/**
 * Adds OAuth protected-resource metadata to an existing inbound auth policy.
 *
 * The returned value remains an {@link AuthFn}: it preserves the ordered auth
 * walk and can be used by any channel. A protocol-aware channel such as
 * `mcpChannel` may additionally publish the metadata and discovery challenge.
 */
export function oauthResource(
  auth: AuthFn<Request> | readonly AuthFn<Request>[],
  options: OAuthResourceOptions,
): OAuthResourceAuth {
  const authorizationServers =
    options.issuer !== undefined ? [options.issuer] : options.authorizationServers;
  if (
    authorizationServers.length === 0 ||
    authorizationServers.some((value) => !isValidOAuthIdentifierUrl(value))
  ) {
    throw new Error(
      "oauthResource requires at least one HTTPS authorization server URL (HTTP is allowed only on loopback).",
    );
  }
  if (options.resource !== undefined && !isValidOAuthIdentifierUrl(options.resource)) {
    throw new Error(
      "oauthResource resource must be an HTTPS URL without credentials, query, or fragment (HTTP is allowed only on loopback).",
    );
  }
  if (options.metadataPath !== undefined && !isValidMetadataPath(options.metadataPath)) {
    throw new Error(
      "oauthResource metadataPath must be an absolute path without a host, query, or fragment.",
    );
  }

  const list: readonly AuthFn<Request>[] = Array.isArray(auth)
    ? (auth as readonly AuthFn<Request>[])
    : [auth as AuthFn<Request>];
  const composed: AuthFn<Request> = async (request) => {
    for (const fn of list) {
      const result = await fn(request);
      if (result) return result;
    }
    return null;
  };
  const declaredChallenges = collectDeclaredChallenges(list);
  const wrapped = withAuthChallenges(
    composed,
    declaredChallenges.length > 0 ? declaredChallenges : [{ scheme: "Bearer" }],
  ) as OAuthResourceAuth;
  Object.defineProperty(wrapped, OAUTH_RESOURCE_SYMBOL, {
    enumerable: false,
    value: options,
  });
  return wrapped;
}

/** @internal */
export function readOAuthResourceOptions(
  auth: AuthFn<Request> | readonly AuthFn<Request>[],
): OAuthResourceOptions | undefined {
  if (Array.isArray(auth)) return undefined;
  return (auth as Partial<OAuthResourceAuth>)[OAUTH_RESOURCE_SYMBOL];
}

const AUTH_CHALLENGES_SYMBOL = Symbol.for("eve.channels.auth.challenges");

/**
 * Attaches declared `www-authenticate` challenges to an {@link AuthFn}
 * without changing its call signature or behavior. {@link routeAuth} reads
 * the declared challenges back when every entry in the walk skips, so the
 * resulting 401 advertises the scheme(s) the configured strategies actually
 * accept (e.g. `Basic` for {@link httpBasic}) instead of a fixed default.
 *
 * Built-in strategies (`httpBasic`, `jwtHmac`, `jwtEcdsa`, `oidc`,
 * `vercelOidc`) already declare their challenge. Use this directly when
 * authoring a custom `AuthFn`:
 *
 * ```ts
 * const apiKey = withAuthChallenges(
 *   (request) => (isValidApiKey(request) ? sessionAuth : null),
 *   [{ scheme: "Bearer" }],
 * );
 * ```
 */
export function withAuthChallenges<TEvent, TResult extends AuthResult = AuthResult>(
  fn: AuthFn<TEvent, TResult>,
  challenges: readonly UnauthorizedChallenge[],
): AuthFn<TEvent, TResult> {
  const wrapped: AuthFn<TEvent, TResult> = (event) => fn(event);
  Object.defineProperty(wrapped, AUTH_CHALLENGES_SYMBOL, {
    value: challenges,
  });
  return wrapped;
}

function getDeclaredChallenges<TEvent>(
  fn: AuthFn<TEvent>,
): readonly UnauthorizedChallenge[] | undefined {
  return (fn as Partial<Record<typeof AUTH_CHALLENGES_SYMBOL, readonly UnauthorizedChallenge[]>>)[
    AUTH_CHALLENGES_SYMBOL
  ];
}

function collectDeclaredChallenges(
  list: readonly AuthFn<Request>[],
): readonly UnauthorizedChallenge[] {
  const seenRendered = new Set<string>();
  const challenges: UnauthorizedChallenge[] = [];
  for (const fn of list) {
    for (const challenge of getDeclaredChallenges(fn) ?? []) {
      const rendered = formatChallenge(challenge);
      if (seenRendered.has(rendered)) continue;
      seenRendered.add(rendered);
      challenges.push(challenge);
    }
  }
  return challenges;
}

/**
 * Walks an `AuthFn` (or array) in order against `request`. The first entry
 * returning a {@link SessionAuthContext} wins; entries returning `null` or
 * `undefined` are skipped. If the walk exhausts without a winner (including
 * the empty-array case), returns a 401 {@link createUnauthorizedResponse}
 * whose `www-authenticate` challenges are collected from the entries'
 * declared schemes (see {@link withAuthChallenges}), falling back to
 * `Bearer` when none declared any. An entry that throws an {@link HttpError}
 * ends the walk with that error's response; other errors propagate.
 *
 * Channel factories that share this resolution policy (e.g. `eveChannel`, or
 * a custom `defineChannel` route handler) should call `routeAuth` rather than
 * re-implement the walk.
 */
export async function routeAuth<TResult extends AuthResult = AuthResult>(
  request: Request,
  auth: AuthFn<Request, TResult> | readonly AuthFn<Request, TResult>[],
): Promise<TResult | Response> {
  const list: readonly AuthFn<Request, TResult>[] = Array.isArray(auth)
    ? (auth as readonly AuthFn<Request, TResult>[])
    : [auth as AuthFn<Request, TResult>];

  try {
    for (const fn of list) {
      const result = await fn(request);
      if (result) return result;
    }
  } catch (error) {
    if (HttpError.is(error)) return error.response;
    throw error;
  }

  const declaredChallenges = collectDeclaredChallenges(list);
  const challenges =
    declaredChallenges.length > 0
      ? addInvalidBearerTokenError(request, declaredChallenges)
      : [{ scheme: "Bearer" } satisfies UnauthorizedChallenge];
  return createUnauthorizedResponse({
    challenges,
  });
}

function addInvalidBearerTokenError(
  request: Request,
  challenges: readonly UnauthorizedChallenge[],
): readonly UnauthorizedChallenge[] {
  const authorization = request.headers.get("authorization");
  if (authorization === null || !/^Bearer(?:\s|$)/i.test(authorization.trim())) {
    return challenges;
  }
  if (!challenges.some((challenge) => challenge.scheme === "Bearer")) {
    return challenges;
  }
  return challenges.map((challenge) =>
    challenge.scheme !== "Bearer" || challenge.parameters?.error !== undefined
      ? challenge
      : {
          ...challenge,
          parameters: {
            ...challenge.parameters,
            error: "invalid_token",
          },
        },
  );
}

/**
 * Returns an {@link AuthFn} for scaffolded apps that makes unfinished
 * production auth fail as an intentional 401 rather than an internal route
 * error. Replace it before serving real users:
 *
 * ```ts
 * eveChannel({ auth: [vercelOidc(), localDev(), placeholderAuth()] });
 * ```
 *
 * Outside production it returns `null`, so the auth walk keeps the same local
 * development behavior as any other skipped entry.
 */
export function placeholderAuth(): AuthFn<Request> {
  return () => {
    if (processPlatformNow().deployment.environment() !== "production") {
      return null;
    }

    throw new UnauthenticatedError({
      code: "eve_production_auth_not_configured",
      message:
        "Production auth is not configured. Replace placeholderAuth() in agent/channels/eve.ts with your app's auth provider.",
    });
  };
}

/**
 * Returns an {@link AuthFn} that accepts any request anonymously, producing
 * a synthetic principal with `principalType: "anonymous"`. Use it as the
 * final entry in an `auth` array to opt routes into unauthenticated access:
 *
 * ```ts
 * eveChannel({ auth: [none()] }); // every request accepted anonymously
 * ```
 *
 * The returned `SessionAuthContext` halts the {@link routeAuth} walk, so
 * `none()` terminates whatever array it appears in. It ignores its event
 * argument, so `TEvent` is inferred from the surrounding array (defaulting
 * to `unknown`) and composes with `AuthFn<Request>` entries without a type
 * argument.
 */
export function none<TEvent = unknown>(): AuthFn<TEvent> {
  return () => ANONYMOUS_SESSION_AUTH_CONTEXT;
}

/** @internal */
export function declaredAuthChallenges(
  auth: AuthFn<Request> | readonly AuthFn<Request>[],
): readonly UnauthorizedChallenge[] {
  return collectDeclaredChallenges(
    Array.isArray(auth) ? (auth as readonly AuthFn<Request>[]) : [auth as AuthFn<Request>],
  );
}

const LOCAL_DEV_AUTH_SYMBOL = Symbol.for("eve.channels.auth.localDev");

/**
 * Returns an {@link AuthFn} that authenticates a synthetic `local-dev`
 * principal while the process is a local development server, and returns
 * `null` everywhere else so the {@link routeAuth} walk falls through to the
 * next entry.
 *
 * A process counts as a local development server when it is `eve dev`
 * (`EVE_DEV=1`) or `vercel dev` (`VERCEL=1` with `VERCEL_ENV=development`).
 * This is a property of the deployment, never of the inbound request, so no
 * request header (for example `Host`) can flip the decision. A production
 * deployment (`eve start`, a Vercel deployment, or any container host) sets
 * neither flag, so `localDev()` authenticates nothing there. Layer a real
 * authenticator on those hosts.
 *
 * On a development server, `localDev()` also refuses requests a browser sent
 * on behalf of another site: a request addressed to a host that is neither
 * loopback nor one of this machine's addresses, or one whose `Origin` is not. Browsers set both themselves and
 * send `Origin` on every cross-origin request that can change state, so a web
 * page cannot use the developer's browser to reach the local agent, including
 * through DNS rebinding. Frontends on any loopback host and port, or on this
 * machine's own address, still authenticate.
 *
 * On `eve dev`, `localDev()` also refuses callers whose connection comes from
 * another machine, such as LAN clients of a server started with
 * `--host 0.0.0.0`. A tunnel or reverse proxy on this machine still forwards
 * its callers as `local-dev`, so expose a development server that way only
 * behind an authenticator that runs before `localDev()`.
 */
export function localDev(): AuthFn<Request> {
  const authenticate: AuthFn<Request> = (request) =>
    isLocalDevelopmentServer() && !isCrossSiteBrowserRequest(request) && !isFromRemotePeer(request)
      ? LOCAL_DEV_SESSION_AUTH_CONTEXT
      : null;
  Object.defineProperty(authenticate, LOCAL_DEV_AUTH_SYMBOL, { value: true });
  return authenticate;
}

/** @internal */
export function isLocalDevAuth(fn: AuthFn<never>): boolean {
  return (
    (fn as Partial<Record<typeof LOCAL_DEV_AUTH_SYMBOL, true>>)[LOCAL_DEV_AUTH_SYMBOL] === true
  );
}

function isCrossSiteBrowserRequest(request: Request): boolean {
  if (!isLocalMachineAddress(new URL(request.url).hostname)) return true;
  const origin = request.headers.get("origin");
  if (origin === null) return false;
  const hostname = URL.parse(origin)?.hostname;
  return hostname === undefined || !isLocalMachineAddress(hostname);
}

function isFromRemotePeer(request: Request): boolean {
  return readTrustedDevelopmentPeer(request.headers) === "remote";
}

const LOCAL_DEV_SESSION_AUTH_CONTEXT: SessionAuthContext = {
  attributes: {},
  authenticator: "local-dev",
  principalId: "local-dev",
  principalType: "local-dev",
};

export {
  verifyVercelOidc,
  vercelSubject,
  vercelOidc,
  type VerifyVercelOidcOptions,
  type VercelSubjectEnvironment,
  type VercelSubjectInput,
  type VercelOidcOptions,
} from "#public/channels/vercel-oidc.js";

/**
 * Options accepted by {@link httpBasic}.
 */
export interface HttpBasicAuthOptions {
  /**
   * Optional `realm` parameter advertised on the `WWW-Authenticate: Basic`
   * challenge (e.g. browsers show it in the native login prompt). Defaults
   * to `"eve"`.
   */
  readonly realm?: string;
}

/**
 * Returns an {@link AuthFn} that verifies HTTP Basic credentials via
 * {@link verifyHttpBasic}. Declares a `Basic` {@link withAuthChallenges}
 * challenge so a {@link routeAuth} 401 advertises `WWW-Authenticate: Basic`
 * (with `realm` first, when given, then `charset="UTF-8"`) instead of the
 * `Bearer` fallback.
 */
export function httpBasic(
  credentials: HttpBasicCredentials,
  options?: HttpBasicAuthOptions,
): AuthFn<Request> {
  const parameters: Record<string, string> = {
    realm: options?.realm ?? "eve",
    charset: "UTF-8",
  };
  let reportedMisconfiguration = false;
  return withAuthChallenges(
    (request) => {
      if (!isHttpBasicStrategyConfigured(credentials)) {
        if (!reportedMisconfiguration) {
          reportedMisconfiguration = true;
          httpBasicLog.error(
            "httpBasic is misconfigured: set both username and password to strings with non-whitespace content. HTTP Basic authentication is disabled until both are configured.",
          );
        }
        return null;
      }
      const result = verifyHttpBasic(request.headers.get("authorization"), credentials);
      return result.ok ? result.sessionAuth : null;
    },
    [
      {
        parameters,
        scheme: "Basic",
      },
    ],
  );
}

/**
 * Returns an {@link AuthFn} that verifies an HMAC-signed bearer JWT via
 * {@link verifyJwtHmac}. Declares a `Bearer` {@link withAuthChallenges}
 * challenge for {@link routeAuth}'s 401.
 */
export function jwtHmac(config: VerifyJwtHmacConfig): AuthFn<Request> {
  return withAuthChallenges(
    async (request) => {
      const token = extractBearerToken(request.headers.get("authorization"));
      const result = await verifyJwtHmac(token, config);
      return result.ok ? result.sessionAuth : null;
    },
    [{ scheme: "Bearer" }],
  );
}

/**
 * Returns an {@link AuthFn} that verifies an ECDSA-signed bearer JWT via
 * {@link verifyJwtEcdsa}. Declares a `Bearer` {@link withAuthChallenges}
 * challenge for {@link routeAuth}'s 401.
 */
export function jwtEcdsa(config: VerifyJwtEcdsaConfig): AuthFn<Request> {
  return withAuthChallenges(
    async (request) => {
      const token = extractBearerToken(request.headers.get("authorization"));
      const result = await verifyJwtEcdsa(token, config);
      return result.ok ? result.sessionAuth : null;
    },
    [{ scheme: "Bearer" }],
  );
}

/**
 * Returns an {@link AuthFn} that verifies an OIDC bearer token on the inbound
 * request via {@link verifyOidc}. Use {@link vercelOidc} instead for
 * Vercel-issued tokens: it preconfigures the issuer, audience, and runtime
 * principal flag. Declares a `Bearer` {@link withAuthChallenges} challenge
 * for {@link routeAuth}'s 401.
 */
export function oidc(config: VerifyOidcConfig): AuthFn<Request> {
  return withAuthChallenges(
    async (request) => {
      const token = extractBearerToken(request.headers.get("authorization"));
      const result = await verifyOidc(token, config);
      return result.ok ? result.sessionAuth : null;
    },
    [{ scheme: "Bearer" }],
  );
}

export function decodeUnverifiedJwtClaims(
  token: string,
): { readonly issuer: string; readonly audiences: readonly string[] } | null {
  let payload: ReturnType<typeof decodeJwt>;
  try {
    payload = decodeJwt(token);
  } catch {
    return null;
  }

  if (typeof payload.iss !== "string" || payload.iss.length === 0) {
    return null;
  }

  const audiences =
    typeof payload.aud === "string"
      ? [payload.aud]
      : Array.isArray(payload.aud)
        ? payload.aud.filter((value): value is string => typeof value === "string")
        : [];

  return { audiences, issuer: payload.iss };
}
