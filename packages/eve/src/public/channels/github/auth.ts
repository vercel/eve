import { createSign } from "node:crypto";

import { createLogger } from "#internal/logging.js";
import type { GitHubWebhookVerifier } from "#public/channels/github/verify.js";
import { parseJsonBody } from "#public/channels/shared/http.js";
import { asRecord, asString } from "#public/channels/shared/json.js";
import { resolveSecret, type SecretProvider } from "#public/channels/shared/verify.js";

const log = createLogger("github.auth");

/** GitHub App id, supplied directly or resolved lazily from a secret manager. */
export type GitHubAppId = number | string | (() => number | string | Promise<number | string>);

/** GitHub App private key, supplied directly or resolved lazily from a secret manager. */
export type GitHubPrivateKey = SecretProvider;

/** GitHub webhook secret, supplied directly or resolved lazily from a secret manager. */
export type GitHubWebhookSecret = SecretProvider;

/** Pre-resolved GitHub installation access token, supplied directly or resolved lazily. */
export type GitHubInstallationToken = SecretProvider;

/** The name the channel answers to in `@mentions` (the GitHub App slug, without `[bot]`). */
export type GitHubBotName = SecretProvider;

/** Credentials used by the native GitHub channel. */
export interface GitHubChannelCredentials {
  readonly appId?: GitHubAppId;
  readonly privateKey?: GitHubPrivateKey;
  readonly webhookSecret?: GitHubWebhookSecret;
  /** The GitHub App's slug, used as `botName` when config does not set one. */
  readonly appSlug?: GitHubBotName;
  /** Pre-resolved installation access token that skips JWT exchange. */
  readonly installationToken?: GitHubInstallationToken;
  /** Custom inbound webhook verifier that skips `GITHUB_WEBHOOK_SECRET`. */
  readonly webhookVerifier?: GitHubWebhookVerifier;
}

/** Options needed by GitHub App auth helpers. */
export interface GitHubAuthApiOptions {
  readonly apiBaseUrl?: string;
  readonly fetch?: typeof fetch;
}

export type GitHubBotNameResolver = () => Promise<string | undefined>;

const installationTokenCache = new Map<string, { expiresAtMs: number; token: string }>();

export async function resolveGitHubAppId(appId?: GitHubAppId): Promise<string> {
  const source = appId ?? process.env.GITHUB_APP_ID;
  if (source === undefined || source === "") {
    throw new Error("githubChannel: GITHUB_APP_ID is required.");
  }
  return String(typeof source === "function" ? await source() : source);
}

export async function resolveGitHubPrivateKey(privateKey?: GitHubPrivateKey): Promise<string> {
  return normalizeGitHubPrivateKey(
    await resolveSecret(
      privateKey,
      "GITHUB_APP_PRIVATE_KEY",
      "githubChannel: GITHUB_APP_PRIVATE_KEY is required.",
    ),
  );
}

export function resolveGitHubWebhookSecret(webhookSecret?: GitHubWebhookSecret): Promise<string> {
  return resolveSecret(
    webhookSecret,
    "GITHUB_WEBHOOK_SECRET",
    "githubChannel: GITHUB_WEBHOOK_SECRET is required.",
  );
}

function createCachedNameResolver(
  sources: readonly (GitHubBotName | undefined)[],
): GitHubBotNameResolver {
  let cached: string | undefined;
  return async () => {
    if (cached !== undefined) return cached;
    for (const source of sources) {
      if (source === undefined) continue;
      const trimmed = (typeof source === "function" ? await source() : source).trim();
      if (trimmed.length > 0) {
        cached = trimmed;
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
  const encode = (v: unknown) => Buffer.from(JSON.stringify(v)).toString("base64url");
  const signingInput = `${encode({ alg: "RS256", typ: "JWT" })}.${encode({
    exp: nowSeconds + 600,
    iat: nowSeconds - 60,
    iss: appId,
  })}`;
  return `${signingInput}.${createSign("RSA-SHA256").update(signingInput).sign(privateKey, "base64url")}`;
}

export async function resolveGitHubInstallationToken(input: {
  readonly api?: GitHubAuthApiOptions;
  readonly credentials?: GitHubChannelCredentials;
  readonly installationId: number | undefined;
}): Promise<string> {
  const preResolved = input.credentials?.installationToken;
  if (preResolved !== undefined) {
    return typeof preResolved === "function" ? await preResolved() : preResolved;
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
  const apiBaseUrl = input.api?.apiBaseUrl ?? "https://api.github.com";
  const cacheKey = `${apiBaseUrl}:${appId}:${input.installationId}`;
  const cached = installationTokenCache.get(cacheKey);
  if (cached !== undefined && Date.now() < cached.expiresAtMs - 60_000) return cached.token;

  const jwt = await createGitHubAppJwt({ appId, privateKey: input.privateKey });
  const response = await (input.api?.fetch ?? fetch)(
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
  const body = asRecord(await parseJsonBody(response));
  if (!response.ok) {
    throw new Error(
      `githubChannel: create installation token failed with HTTP ${response.status}.`,
    );
  }
  const token = asString(body?.token);
  if (!token) {
    throw new Error("githubChannel: installation token response did not include a token.");
  }
  const parsedExpiry = typeof body?.expires_at === "string" ? Date.parse(body.expires_at) : NaN;
  const expiresAtMs = Number.isFinite(parsedExpiry) ? parsedExpiry : Date.now() + 3_600_000;
  installationTokenCache.set(cacheKey, { expiresAtMs, token });
  return token;
}
