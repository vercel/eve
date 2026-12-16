import { createHash, timingSafeEqual } from "node:crypto";

import type {
  ResolvedHttpBasicAuthStrategy,
  RouteStrategyAuthenticationResult,
} from "#channel/auth/types.js";

export function authenticateHttpBasicStrategy(input: {
  readonly authorization: string;
  readonly strategy: ResolvedHttpBasicAuthStrategy;
}): RouteStrategyAuthenticationResult {
  if (!isHttpBasicStrategyConfigured(input.strategy)) {
    return { kind: "not-authenticated" };
  }

  const credentials = parseBasicAuthorizationHeader(input.authorization);

  if (credentials === null) {
    return {
      kind: "not-authenticated",
    };
  }

  const usernameMatches = timingSafeStringEquals(
    normalizeCredential(credentials.username),
    normalizeCredential(input.strategy.username),
  );
  const passwordMatches = timingSafeStringEquals(
    normalizeCredential(credentials.password),
    normalizeCredential(input.strategy.password),
  );

  if (!usernameMatches || !passwordMatches) {
    return {
      kind: "not-authenticated",
    };
  }

  return {
    kind: "authenticated",
    principal: {
      attributes: Object.freeze({}),
      authenticator: "http-basic",
      claims: Object.freeze({}),
      principalId: input.strategy.username,
      principalType: "user",
    },
  };
}

export function isHttpBasicStrategyConfigured(strategy: {
  readonly password: string;
  readonly username: string;
}): boolean {
  return (
    typeof strategy?.username === "string" &&
    strategy.username.trim().length > 0 &&
    typeof strategy.password === "string" &&
    strategy.password.trim().length > 0
  );
}

function parseBasicAuthorizationHeader(value: string): {
  readonly password: string;
  readonly username: string;
} | null {
  const match = /^Basic\s+(.+)$/i.exec(value);

  if (match === null) {
    return null;
  }

  const encodedCredentials = match[1];

  if (encodedCredentials === undefined) {
    return null;
  }

  let decoded: string;

  try {
    decoded = Buffer.from(encodedCredentials, "base64").toString("utf8");
  } catch {
    return null;
  }

  const separatorIndex = decoded.indexOf(":");

  if (separatorIndex === -1) {
    return null;
  }

  return {
    password: decoded.slice(separatorIndex + 1),
    username: decoded.slice(0, separatorIndex),
  };
}

function normalizeCredential(value: string): string {
  return value.normalize("NFC");
}

function timingSafeStringEquals(left: string, right: string): boolean {
  return timingSafeEqual(hashString(left), hashString(right));
}

function hashString(value: string): Buffer<ArrayBuffer> {
  return createHash("sha256").update(value, "utf8").digest();
}
