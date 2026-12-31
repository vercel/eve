import { createSecretKey } from "node:crypto";

import { jwtVerify } from "jose";

import {
  areTokenClaimMatchersSatisfied,
  createJwtAuthenticatedCallerPrincipal,
} from "#channel/auth/token-claims.js";
import type {
  ResolvedJwtHmacAuthStrategy,
  RouteStrategyAuthenticationResult,
} from "#channel/auth/types.js";

export async function authenticateJwtHmacStrategy(input: {
  readonly token: string;
  readonly strategy: ResolvedJwtHmacAuthStrategy;
}): Promise<RouteStrategyAuthenticationResult> {
  if (typeof input.strategy.secret !== "string" || input.strategy.secret.trim().length === 0) {
    return {
      kind: "not-authenticated",
    };
  }

  try {
    const verified = await jwtVerify(
      input.token,
      createSecretKey(Buffer.from(input.strategy.secret, "utf8")),
      {
        algorithms: [input.strategy.algorithm],
        audience: [...input.strategy.audiences],
        clockTolerance: input.strategy.clockSkewSeconds,
        issuer: input.strategy.issuer,
      },
    );

    if (typeof verified.payload.sub !== "string" || verified.payload.sub.length === 0) {
      return {
        kind: "not-authenticated",
      };
    }

    if (!areTokenClaimMatchersSatisfied(verified.payload, input.strategy)) {
      return {
        kind: "caller-not-allowed",
      };
    }

    return {
      kind: "authenticated",
      principal: createJwtAuthenticatedCallerPrincipal({
        authenticator: "jwt-hmac",
        payload: verified.payload,
        principalType: "service",
      }),
    };
  } catch {
    return {
      kind: "not-authenticated",
    };
  }
}
