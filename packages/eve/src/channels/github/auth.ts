import { createSign } from "node:crypto";

import { createLogger } from "#context/logging.js";
import { isObject } from "#shared/guards.js";
import type { GitHubWebhookVerifier } from "#channels/github/verify.js";

const log = createLogger("github.auth");

/** GitHub App id, supplied directly or resolved lazily from a secret manager. */
export type GitHubAppId = number | string | (() => number | string | Promise<number | string>);

/** GitHub App private key, supplied directly or resolved lazily from a secret manager. */
export type GitHubPrivateKey = string | (() => string | Promise<string>);

/** GitHub webhook secret, supplied directly or resolved lazily from a secret manager. */
export type GitHubWebhookSecret = string | (() => string | Promise<string>);

/** Repository target passed to a function-valued {@link GitHubInstallationToken}. */
export interface GitHubTokenRepository {
  readonly owner: string;
  readonly repo: string;
}

/**
 * Pre-resolved GitHub installation access token, supplied directly or
 * resolved lazily from a secret manager. When present, eve skips the native
 * `appId`/`privateKey`/`installationId` JWT-minting path. Integrations such
 * as Connect derive the installation token out-of-band and set this field.
 */
export type GitHubInstallationToken =
  | string
  | ((repository?: GitHubTokenRepository) => string | Promise<string>);

/**
 * The name the channel answers to in `@mentions` (the GitHub App slug,
 * without the `[bot]` suffix), supplied directly or resolved lazily.
 *
 * A lazy resolver runs on first use inside request handling, where
 * credentials that only exist per request (such as the Vercel OIDC token
 * behind Connect metadata lookups) are available; a fulfilled value is
 * cached, and a rejection is retried on the next event instead of pinned.
 */
export type GitHubBotName = string | (() => string | Promise<string>);

/** Credentials used by the native GitHub channel. */
export interface GitHubChannelCredentials {
  readonly appId?: GitHubAppId;
  readonly privateKey?: GitHubPrivateKey;
  readonly webhookSecret?: GitHubWebhookSecret;
  /**
   * The GitHub App's slug (its `@mention` handle, without the `[bot]`
   * suffix), supplied directly or resolved lazily. Used as the channel's
   * `botName` when the config does not set one, so integrations that broker
   * credentials can make mention dispatch work with no explicit
   * configuration.
   */
  readonly appSlug?: GitHubBotName;
  /**
   * Pre-resolved GitHub installation access token. When supplied, eve uses
   * it directly for authenticated GitHub API calls and skips the native
   * `appId`/`privateKey` JWT exchange; `installationId` is not required.
   * Integrations such as Connect derive the token out-of-band and set this
   * field.
   */
  readonly installationToken?: GitHubInstallationToken;
  /**
   * Custom inbound webhook verifier. When supplied, eve skips the
   * `GITHUB_WEBHOOK_SECRET` fallback and delegates verification to this
   * function. Integrations such as Connect authenticate webhooks
   * out-of-band and set this field.
   */
  readonly webhookVerifier?: GitHubWebhookVerifier;
}

/** Options needed by GitHub App auth helpers. */
export interface GitHubAuthApiOptions {
  readonly apiBaseUrl?: string;
  readonly fetch?: typeof fetch;
  /**
   * GitHub web origin used for repository checkouts and Git broker rules, such as
   * `https://github.acme.internal` for GitHub Enterprise Server or `https://acme.ghe.com`
   * for GitHub Enterprise Cloud with data residency. Defaults to `https://github.com`.
   */
  readonly webBaseUrl?: string;
}

export function normalizeGitHubApiBaseUrl(apiBaseUrl?: string): string {
  return (apiBaseUrl ?? "https://api.github.com").replace(/\/+$/u, "");
}

interface CachedInstallationToken {
  readonly expiresAtMs: number;
  readonly token: string;
}

const installationTokenCache = new Map<string, CachedInstallationToken>();
const TOKEN_REFRESH_SKEW_MS = 60_000;

export async function resolveGitHubAppId(appId?: GitHubAppId): Promise<string> {
  const source = appId ?? process.env.GITHUB_APP_ID;
  if (source === undefined || source === "") {
    throw new Error("githubChannel: GITHUB_APP_ID is required.");
  }
  const value = typeof source === "function" ? await source() : source;
  return String(value);
}

export async function resolveGitHubPrivateKey(privateKey?: GitHubPrivateKey): Promise<string> {
  const source = privateKey ?? process.env.GITHUB_APP_PRIVATE_KEY;
  if (!source) {
    throw new Error("githubChannel: GITHUB_APP_PRIVATE_KEY is required.");
  }
  const value = typeof source === "function" ? await source() : source;
  return normalizeGitHubPrivateKey(value);
}

export async function resolveGitHubWebhookSecret(
  webhookSecret?: GitHubWebhookSecret,
): Promise<string> {
  const source = webhookSecret ?? process.env.GITHUB_WEBHOOK_SECRET;
  if (!source) {
    throw new Error("githubChannel: GITHUB_WEBHOOK_SECRET is required.");
  }
  return typeof source === "function" ? await source() : source;
}

export type GitHubBotNameResolver = () => Promise<string | undefined>;

function createCachedNameResolver(
  sources: readonly (GitHubBotName | undefined)[],
): GitHubBotNameResolver {
  let cached: string | undefined;
  return async () => {
    if (cached !== undefined) {
      return cached;
    }
    for (const source of sources) {
      if (source === undefined) continue;
      const name = normalizeBotName(typeof source === "function" ? await source() : source);
      if (name !== undefined) {
        cached = name;
        return cached;
      }
    }
    return undefined;
  };
}

export function createGitHubBotNameResolver(input: {
  readonly botName?: GitHubBotName;
  readonly credentials?: GitHubChannelCredentials;
}): GitHubBotNameResolver {
  const resolve = createCachedNameResolver([
    input.botName,
    input.credentials?.appSlug,
    process.env.GITHUB_APP_SLUG,
  ]);
  return async () => {
    try {
      return await resolve();
    } catch (error) {
      log.warn("githubChannel: botName resolver failed; retrying on the next event", { error });
      return undefined;
    }
  };
}

export function createGitHubAppSlugResolver(input: {
  readonly credentials?: GitHubChannelCredentials;
}): GitHubBotNameResolver {
  return createCachedNameResolver([input.credentials?.appSlug, process.env.GITHUB_APP_SLUG]);
}

function normalizeBotName(value: string): string | undefined {
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

export function normalizeGitHubPrivateKey(privateKey: string): string {
  return privateKey.replace(/\\n/gu, "\n");
}

export async function createGitHubAppJwt(input: {
  readonly appId?: GitHubAppId;
  readonly now?: Date;
  readonly privateKey?: GitHubPrivateKey;
}): Promise<string> {
  const appId = await resolveGitHubAppId(input.appId);
  const privateKey = await resolveGitHubPrivateKey(input.privateKey);
  const nowSeconds = Math.floor((input.now?.getTime() ?? Date.now()) / 1000);
  const header = { alg: "RS256", typ: "JWT" };
  const payload = {
    exp: nowSeconds + 10 * 60,
    iat: nowSeconds - 60,
    iss: appId,
  };
  const signingInput = `${base64UrlJson(header)}.${base64UrlJson(payload)}`;
  const signature = createSign("RSA-SHA256").update(signingInput).sign(privateKey, "base64url");
  return `${signingInput}.${signature}`;
}

export function hasGitHubInstallationAuth(input: {
  readonly credentials?: GitHubChannelCredentials;
  readonly installationId?: number;
}): boolean {
  return input.credentials?.installationToken !== undefined || input.installationId !== undefined;
}

export async function resolveGitHubInstallationToken(input: {
  readonly api?: GitHubAuthApiOptions;
  readonly credentials?: GitHubChannelCredentials;
  readonly installationId: number | undefined;
  readonly repository?: GitHubTokenRepository;
}): Promise<string> {
  const installationToken = input.credentials?.installationToken;
  if (installationToken !== undefined) {
    return typeof installationToken === "function"
      ? await installationToken(input.repository)
      : installationToken;
  }

  if (input.installationId === undefined) {
    throw new Error(
      "githubChannel: installationId is required for authenticated GitHub API calls.",
    );
  }

  return createGitHubInstallationToken({
    api: input.api,
    appId: input.credentials?.appId,
    installationId: input.installationId,
    privateKey: input.credentials?.privateKey,
  });
}

export async function createGitHubInstallationToken(input: {
  readonly api?: GitHubAuthApiOptions;
  readonly appId?: GitHubAppId;
  readonly installationId: number;
  readonly privateKey?: GitHubPrivateKey;
}): Promise<string> {
  const appId = await resolveGitHubAppId(input.appId);
  const apiBaseUrl = normalizeGitHubApiBaseUrl(input.api?.apiBaseUrl);
  const cacheKey = `${apiBaseUrl}:${appId}:${input.installationId}`;
  const cached = installationTokenCache.get(cacheKey);
  if (cached !== undefined && Date.now() < cached.expiresAtMs - TOKEN_REFRESH_SKEW_MS) {
    return cached.token;
  }

  const jwt = await createGitHubAppJwt({
    appId,
    privateKey: input.privateKey,
  });
  const apiFetch = input.api?.fetch ?? fetch;
  const response = await apiFetch(
    `${apiBaseUrl}/app/installations/${input.installationId}/access_tokens`,
    {
      headers: {
        accept: "application/vnd.github+json",
        authorization: `Bearer ${jwt}`,
        "x-github-api-version": "2022-11-28",
      },
      method: "POST",
    },
  );
  const body = await parseJsonBody(response);
  if (!response.ok) {
    throw new Error(
      `githubChannel: create installation token failed with HTTP ${response.status}.`,
    );
  }
  if (!isObject(body) || typeof body.token !== "string") {
    throw new Error("githubChannel: installation token response did not include a token.");
  }

  const expiresAtMs = parseExpiryMs(body.expires_at);
  installationTokenCache.set(cacheKey, { expiresAtMs, token: body.token });
  return body.token;
}

function base64UrlJson(value: unknown): string {
  return Buffer.from(JSON.stringify(value)).toString("base64url");
}

async function parseJsonBody(response: Response): Promise<unknown> {
  const text = await response.text();
  if (!text) return null;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return text;
  }
}

function parseExpiryMs(value: unknown): number {
  if (typeof value === "string") {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return Date.now() + 60 * 60 * 1000;
}
