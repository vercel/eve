const DEFAULT_GITHUB_HOST = "github.com";

export interface GitHubEndpoints {
  readonly apiBaseUrl: string;
  readonly apiHost: string;
  readonly graphqlUrl: string;
  readonly host: string;
  readonly isEnterprise: boolean;
  readonly uploadsHost: string;
  readonly webOrigin: string;
}

export function normalizeGitHubHost(host?: string): string {
  const raw = host?.trim();
  if (!raw) return DEFAULT_GITHUB_HOST;
  if (/[\s/?#@*]/u.test(raw) || raw.includes("://")) {
    throw new Error(
      `Invalid GitHub host ${JSON.stringify(host)}. Provide a bare hostname such as "github.com", "acme.ghe.com", or "github.acme.internal".`,
    );
  }
  let parsed: URL;
  try {
    parsed = new URL(`https://${raw}`);
  } catch {
    throw new Error(
      `Invalid GitHub host ${JSON.stringify(host)}. Provide a bare hostname such as "github.com", "acme.ghe.com", or "github.acme.internal".`,
    );
  }
  if (!parsed.hostname || parsed.pathname !== "/" || parsed.username || parsed.password) {
    throw new Error(
      `Invalid GitHub host ${JSON.stringify(host)}. Provide a bare hostname such as "github.com", "acme.ghe.com", or "github.acme.internal".`,
    );
  }
  return parsed.host.toLowerCase();
}

export function normalizeGitHubApiBaseUrl(apiBaseUrl: string): string {
  const raw = apiBaseUrl.trim();
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error(`Invalid GitHub apiBaseUrl ${JSON.stringify(apiBaseUrl)}.`);
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new Error(`GitHub apiBaseUrl must use http or https: ${JSON.stringify(apiBaseUrl)}.`);
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new Error(
      `GitHub apiBaseUrl must not contain credentials, query parameters, or fragments: ${JSON.stringify(apiBaseUrl)}.`,
    );
  }
  const pathname = parsed.pathname.replace(/\/+$/u, "");
  return `${parsed.origin}${pathname}`;
}

export function resolveGitHubEndpoints(input?: {
  readonly apiBaseUrl?: string;
  readonly host?: string;
}): GitHubEndpoints {
  const host = normalizeGitHubHost(input?.host);
  const webOrigin = `https://${host}`;
  const isDefault = host === DEFAULT_GITHUB_HOST;
  const isDataResidency = !isDefault && host.endsWith(".ghe.com");

  let apiHost: string;
  let apiBaseUrl: string;
  let graphqlUrl: string;
  let uploadsHost: string;

  if (isDefault || isDataResidency) {
    apiHost = `api.${host}`;
    apiBaseUrl = `https://${apiHost}`;
    graphqlUrl = `${apiBaseUrl}/graphql`;
    uploadsHost = `uploads.${host}`;
  } else {
    apiHost = host;
    apiBaseUrl = `${webOrigin}/api/v3`;
    graphqlUrl = `${webOrigin}/api/graphql`;
    uploadsHost = host;
  }

  if (input?.apiBaseUrl !== undefined) {
    apiBaseUrl = normalizeGitHubApiBaseUrl(input.apiBaseUrl);
    apiHost = new URL(apiBaseUrl).host.toLowerCase();
    graphqlUrl = apiBaseUrl.endsWith("/api/v3")
      ? `${apiBaseUrl.slice(0, -"/api/v3".length)}/api/graphql`
      : `${apiBaseUrl}/graphql`;
  }

  return {
    apiBaseUrl,
    apiHost,
    graphqlUrl,
    host,
    isEnterprise: !isDefault,
    uploadsHost,
    webOrigin,
  };
}
