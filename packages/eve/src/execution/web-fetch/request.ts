import { REDIRECT_STATUSES, requestPublicDestination } from "#execution/public-destination.js";

const MAX_REDIRECTS = 10;
const WEB_FETCH_DESTINATION_POLICY = { allowLoopback: false } as const;

interface PublicUrlRequestOptions {
  readonly headers: Readonly<Record<string, string>>;
  readonly maxResponseSize: number;
  readonly onRedirect?: (redirect: {
    readonly from: URL;
    readonly redirectCount: number;
    readonly to: URL;
  }) => Promise<void> | void;
  readonly signal: AbortSignal;
}

export async function requestPublicUrl(
  urlText: string,
  options: PublicUrlRequestOptions,
): Promise<Response> {
  let url = parseHttpsUrl(urlText);

  for (let redirectCount = 0; ; redirectCount++) {
    const canFollowRedirect = redirectCount < MAX_REDIRECTS;
    const response = await requestPublicDestination(url, WEB_FETCH_DESTINATION_POLICY, {
      headers: options.headers,
      maxResponseSize: options.maxResponseSize,
      ...(canFollowRedirect && { redirect: "manual" }),
      signal: options.signal,
    });

    const location = response.headers.get("location");

    if (location !== null && REDIRECT_STATUSES.has(response.status) && canFollowRedirect) {
      const nextUrl = parseHttpsUrl(new URL(location, url).toString());
      if (options.onRedirect !== undefined) {
        await options.onRedirect({ from: url, redirectCount: redirectCount + 1, to: nextUrl });
      }
      url = nextUrl;
      continue;
    }

    return response;
  }
}

export function parseHttpsUrl(urlText: string): URL {
  let url: URL;

  try {
    url = new URL(urlText);
  } catch {
    throw new Error("URL must be a valid absolute https:// URL.");
  }

  if (url.protocol !== "https:") {
    throw new Error("URL must start with https://");
  }

  return url;
}
