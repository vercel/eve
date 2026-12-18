import {
  assertPublicHostname,
  cancelResponseBody,
  readBoundedResponse,
  requestPublicDestination,
} from "#execution/public-destination.js";

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const MAX_REDIRECTS = 10;
const WEB_FETCH_DESTINATION_POLICY = { allowLoopback: false } as const;

interface PublicUrlRequestOptions {
  readonly headers: Readonly<Record<string, string>>;
  readonly maxResponseSize: number;
  readonly signal: AbortSignal;
}

export async function requestPublicUrl(
  urlText: string,
  options: PublicUrlRequestOptions,
): Promise<Response> {
  let url = parseHttpsUrl(urlText);

  for (let redirectCount = 0; ; redirectCount++) {
    assertPublicHostname(url.hostname, WEB_FETCH_DESTINATION_POLICY);
    const response = await requestPublicDestination(url, WEB_FETCH_DESTINATION_POLICY, {
      headers: options.headers,
      redirect: "manual",
      signal: options.signal,
    });

    const location = response.headers.get("location");

    if (
      location !== null &&
      REDIRECT_STATUSES.has(response.status) &&
      redirectCount < MAX_REDIRECTS
    ) {
      await cancelResponseBody(response);
      url = parseHttpsUrl(new URL(location, url).toString());
      continue;
    }

    return await readBoundedResponse(response, options.maxResponseSize);
  }
}

function parseHttpsUrl(urlText: string): URL {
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
