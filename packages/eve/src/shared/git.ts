import { Buffer } from "node:buffer";

import type { SandboxNetworkPolicy } from "./sandbox-network-policy.js";

export function isFullGitSha(value: string): boolean {
  return /^[a-f0-9]{40}$/iu.test(value);
}

export function isValidGitRef(value: string): boolean {
  return !(
    value.length === 0 ||
    value.startsWith("-") ||
    value.endsWith(".") ||
    value.endsWith("/") ||
    value.includes("..") ||
    value.includes("//") ||
    value.includes("@{") ||
    value.includes("\\") ||
    value
      .split("/")
      .some((part) => part.length === 0 || part.startsWith(".") || part.endsWith(".lock")) ||
    // eslint-disable-next-line no-control-regex -- Git refs must reject ASCII control characters.
    /[\x00-\x20\x7f~^:?*[]/u.test(value)
  );
}

const DEFAULT_GITHUB_WEB_BASE_URL = "https://github.com";

export function normalizeGitHubWebBaseUrl(webBaseUrl?: string): string {
  const raw = webBaseUrl?.trim();
  if (!raw) return DEFAULT_GITHUB_WEB_BASE_URL;
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error(`Invalid GitHub webBaseUrl: ${JSON.stringify(webBaseUrl)}.`);
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new Error(`GitHub webBaseUrl must use http or https: ${JSON.stringify(webBaseUrl)}.`);
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new Error(
      `GitHub webBaseUrl must not contain credentials, query parameters, or fragments: ${JSON.stringify(webBaseUrl)}.`,
    );
  }
  const pathname = parsed.pathname.replace(/\/+$/u, "");
  return `${parsed.origin}${pathname}`;
}

export function gitHubRemoteUrl(input: {
  readonly owner: string;
  readonly repo: string;
  readonly webBaseUrl?: string;
}): string {
  return `${normalizeGitHubWebBaseUrl(input.webBaseUrl)}/${input.owner}/${input.repo}.git`;
}

export function gitHubGitBrokerNetworkPolicy(
  token: string,
  webBaseUrl?: string,
): SandboxNetworkPolicy {
  const authorization = `Basic ${Buffer.from(`x-access-token:${token}`).toString("base64")}`;
  const rule = [{ transform: [{ headers: { Authorization: authorization } }] }];
  const host = new URL(normalizeGitHubWebBaseUrl(webBaseUrl)).host.toLowerCase();
  const hosts =
    host === "github.com" || host.endsWith(".ghe.com") ? [host, `codeload.${host}`] : [host];
  const allow: Record<string, typeof rule | []> = { "*": [] };
  for (const entry of hosts) allow[entry] = rule;
  return { allow };
}
