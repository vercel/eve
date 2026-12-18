import type { ConnectionAuthorizationChallenge } from "#connections/errors.js";
import type { AuthorizationDefinition } from "#shared/connection-types.js";

const LOCAL_HTTP_VERCEL_CONNECT_HOSTNAMES = new Set(["127.0.0.1", "0.0.0.0", "::1", "[::1]"]);

export function resolveAuthorizationCallbackUrl(input: {
  readonly authorization: Readonly<AuthorizationDefinition>;
  readonly callbackUrl: string;
}): string {
  if (input.authorization.vercelConnect === undefined) return input.callbackUrl;
  return vercelConnectCallbackUrl(input.callbackUrl);
}

export function vercelConnectCallbackUrl(callbackUrl: string): string {
  let url: URL;
  try {
    url = new URL(callbackUrl);
  } catch {
    return callbackUrl;
  }

  if (url.protocol !== "http:" || !LOCAL_HTTP_VERCEL_CONNECT_HOSTNAMES.has(url.hostname)) {
    return callbackUrl;
  }

  url.hostname = "localhost";
  return url.toString();
}

export function stampChallengeDisplayName(
  challenge: ConnectionAuthorizationChallenge,
  authorization: Readonly<AuthorizationDefinition>,
): ConnectionAuthorizationChallenge {
  const displayName = authorization.displayName ?? challenge.displayName;
  if (displayName === challenge.displayName) return challenge;
  return { ...challenge, displayName };
}
