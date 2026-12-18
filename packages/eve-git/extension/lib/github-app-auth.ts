import { createSign } from "node:crypto";

import { resolveGitHubEndpoints } from "./github-hosts.ts";

/** Target repository or owner passed to a custom app-scoped GitHub token resolver. */
export interface GitHubAppTokenRequest {
  /** The GitHub organization or user account the command targets. */
  readonly owner: string;
  /** The repository name within `owner`, or `null` for owner-wide commands. */
  readonly name: string | null;
  /** The full `owner/name` repository, or `null` for owner-wide commands. */
  readonly repository: string | null;
  /** Installation permission strings configured on `github.permissions` (for example `"contents:write"`). */
  readonly permissions?: readonly string[];
}

/** Resolves a GitHub App or service token for one declared owner or repository target. */
export type GitHubAppTokenResolver = (request: GitHubAppTokenRequest) => string | Promise<string>;

/** Options for {@link gitHubAppTokenProvider}, which mints installation tokens from your own GitHub App without Vercel Connect. */
export interface GitHubAppTokenProviderOptions {
  /** GitHub App ID, supplied directly or resolved lazily. Defaults to `GITHUB_APP_ID`. */
  readonly appId?: number | string | (() => number | string | Promise<number | string>);
  /** GitHub App PEM private key, supplied directly or resolved lazily. Defaults to `GITHUB_APP_PRIVATE_KEY`. */
  readonly privateKey?: string | (() => string | Promise<string>);
  /** GitHub host such as `"github.com"`, `"acme.ghe.com"`, or `"github.acme.internal"`. Defaults to `"github.com"`. */
  readonly host?: string;
  /** Optional REST API base URL override. */
  readonly apiBaseUrl?: string;
  /** Optional custom `fetch` implementation. */
  readonly fetch?: typeof fetch;
}

interface CachedToken {
  readonly expiresAtMs: number;
  readonly token: string;
}

const TOKEN_REFRESH_SKEW_MS = 60_000;
const INSTALLATION_ID_TTL_MS = 5 * 60_000;
const MAX_CACHE_ENTRIES = 256;

/**
 * Creates a {@link GitHubAppTokenResolver} backed by a self-managed GitHub App (`appId` + `privateKey`,
 * falling back to `GITHUB_APP_ID` and `GITHUB_APP_PRIVATE_KEY`). Looks up the App's installation for
 * each target repository or owner, mints a scoped installation access token, and caches tokens until
 * shortly before expiry.
 */
export function gitHubAppTokenProvider(
  options: GitHubAppTokenProviderOptions = {},
): GitHubAppTokenResolver {
  const endpoints = resolveGitHubEndpoints({
    apiBaseUrl: options.apiBaseUrl,
    host: options.host,
  });
  const apiFetch = options.fetch ?? fetch;
  const installationCache = new Map<
    string,
    { readonly expiresAtMs: number; readonly id: number }
  >();
  const tokenCache = new Map<string, CachedToken>();

  return async (request: GitHubAppTokenRequest): Promise<string> => {
    const appId = await resolveAppId(options.appId);
    const privateKey = await resolvePrivateKey(options.privateKey);
    const owner = request.owner.toLowerCase();
    const name = request.name?.toLowerCase() ?? null;
    const permissionKey = request.permissions
      ? [...new Set(request.permissions)].sort().join(",")
      : "";
    const tokenKey = `${appId}:${owner}:${name ?? "*"}:${permissionKey}`;
    const cachedToken = tokenCache.get(tokenKey);
    if (cachedToken !== undefined && Date.now() < cachedToken.expiresAtMs - TOKEN_REFRESH_SKEW_MS) {
      return cachedToken.token;
    }

    const jwt = createAppJwt(appId, privateKey);
    const installationId = await resolveInstallationId({
      apiBaseUrl: endpoints.apiBaseUrl,
      apiFetch,
      appId,
      cache: installationCache,
      jwt,
      name: request.name,
      owner: request.owner,
    });

    const body: Record<string, unknown> = {};
    if (request.name !== null) body.repositories = [request.name];
    if (request.permissions !== undefined && request.permissions.length > 0) {
      body.permissions = parseGitHubPermissions(request.permissions);
    }

    const response = await apiFetch(
      `${endpoints.apiBaseUrl}/app/installations/${installationId}/access_tokens`,
      {
        body: JSON.stringify(body),
        headers: {
          accept: "application/vnd.github+json",
          authorization: `Bearer ${jwt}`,
          "content-type": "application/json",
          "x-github-api-version": "2022-11-28",
        },
        method: "POST",
      },
    );
    const payload = await readJson(response);
    if (!response.ok) {
      const detail = readErrorMessage(payload);
      throw new Error(
        `GitHub installation token request failed with HTTP ${response.status}${detail ? `: ${detail}` : ""}.`,
      );
    }
    if (!isRecord(payload) || typeof payload.token !== "string" || payload.token.length === 0) {
      throw new Error("GitHub installation token response did not include a token.");
    }
    const expiresAtMs = parseExpiryMs(payload.expires_at);
    setBounded(tokenCache, tokenKey, { expiresAtMs, token: payload.token });
    return payload.token;
  };
}

async function resolveInstallationId(input: {
  readonly apiBaseUrl: string;
  readonly apiFetch: typeof fetch;
  readonly appId: string;
  readonly cache: Map<string, { readonly expiresAtMs: number; readonly id: number }>;
  readonly jwt: string;
  readonly name: string | null;
  readonly owner: string;
}): Promise<number> {
  const key = `${input.appId}:${input.owner.toLowerCase()}:${input.name?.toLowerCase() ?? "*"}`;
  const cached = input.cache.get(key);
  if (cached !== undefined && Date.now() < cached.expiresAtMs) {
    return cached.id;
  }

  const paths =
    input.name !== null
      ? [`/repos/${encodeURIComponent(input.owner)}/${encodeURIComponent(input.name)}/installation`]
      : [
          `/orgs/${encodeURIComponent(input.owner)}/installation`,
          `/users/${encodeURIComponent(input.owner)}/installation`,
        ];

  let lastStatus = 0;
  let lastDetail: string | undefined;
  for (const path of paths) {
    const response = await input.apiFetch(`${input.apiBaseUrl}${path}`, {
      headers: {
        accept: "application/vnd.github+json",
        authorization: `Bearer ${input.jwt}`,
        "x-github-api-version": "2022-11-28",
      },
      method: "GET",
    });
    const payload = await readJson(response);
    if (response.ok) {
      if (!isRecord(payload) || typeof payload.id !== "number") {
        throw new Error(
          `GitHub installation lookup for ${path} did not include an installation id.`,
        );
      }
      setBounded(input.cache, key, {
        expiresAtMs: Date.now() + INSTALLATION_ID_TTL_MS,
        id: payload.id,
      });
      return payload.id;
    }
    lastStatus = response.status;
    lastDetail = readErrorMessage(payload);
    if (response.status !== 404) break;
  }

  const target = input.name !== null ? `${input.owner}/${input.name}` : input.owner;
  throw new Error(
    `Could not find a GitHub App installation for ${target} (HTTP ${lastStatus}${lastDetail ? `: ${lastDetail}` : ""}).`,
  );
}

function parseGitHubPermissions(permissions: readonly string[]): Record<string, string> {
  const result: Record<string, string> = {};
  for (const entry of permissions) {
    const separator = entry.indexOf(":");
    if (separator <= 0 || separator === entry.length - 1 || entry.includes(":", separator + 1)) {
      throw new Error(
        `Invalid GitHub permission ${JSON.stringify(entry)}. Expected "<scope>:<level>", such as "contents:write".`,
      );
    }
    const scope = entry.slice(0, separator).trim();
    const level = entry.slice(separator + 1).trim();
    if (!scope || !level) {
      throw new Error(
        `Invalid GitHub permission ${JSON.stringify(entry)}. Expected "<scope>:<level>", such as "contents:write".`,
      );
    }
    result[scope] = level;
  }
  return result;
}

async function resolveAppId(appId?: GitHubAppTokenProviderOptions["appId"]): Promise<string> {
  const source = appId ?? process.env.GITHUB_APP_ID;
  if (source === undefined || source === "") {
    throw new Error("gitHubAppTokenProvider: GITHUB_APP_ID is required.");
  }
  const value = typeof source === "function" ? await source() : source;
  const normalized = String(value).trim();
  if (!normalized) throw new Error("gitHubAppTokenProvider: GITHUB_APP_ID is required.");
  return normalized;
}

async function resolvePrivateKey(
  privateKey?: GitHubAppTokenProviderOptions["privateKey"],
): Promise<string> {
  const source = privateKey ?? process.env.GITHUB_APP_PRIVATE_KEY;
  if (!source) {
    throw new Error("gitHubAppTokenProvider: GITHUB_APP_PRIVATE_KEY is required.");
  }
  const value = typeof source === "function" ? await source() : source;
  return value.replace(/\\n/gu, "\n");
}

function createAppJwt(appId: string, privateKey: string): string {
  const nowSeconds = Math.floor(Date.now() / 1000);
  const header = Buffer.from(JSON.stringify({ alg: "RS256", typ: "JWT" })).toString("base64url");
  const payload = Buffer.from(
    JSON.stringify({ exp: nowSeconds + 10 * 60, iat: nowSeconds - 60, iss: appId }),
  ).toString("base64url");
  const signingInput = `${header}.${payload}`;
  const signature = createSign("RSA-SHA256").update(signingInput).sign(privateKey, "base64url");
  return `${signingInput}.${signature}`;
}

function parseExpiryMs(value: unknown): number {
  if (typeof value === "string") {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return Date.now() + 60 * 60 * 1000;
}

function setBounded<T>(cache: Map<string, T>, key: string, value: T): void {
  if (cache.size >= MAX_CACHE_ENTRIES && !cache.has(key)) {
    const first = cache.keys().next().value;
    if (first !== undefined) cache.delete(first);
  }
  cache.set(key, value);
}

async function readJson(response: Response): Promise<unknown> {
  const text = await response.text();
  if (!text) return null;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return text;
  }
}

function readErrorMessage(payload: unknown): string | undefined {
  return isRecord(payload) && typeof payload.message === "string" && payload.message.length > 0
    ? payload.message
    : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}
