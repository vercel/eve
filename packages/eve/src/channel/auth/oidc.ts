import type { JWTPayload } from "jose";
import { createRemoteJWKSet, customFetch, decodeJwt, jwtVerify } from "jose";
import { z } from "zod";

import { readBoundedBytes } from "#attachments/limited-read.js";
import {
  areTokenClaimMatchersSatisfied,
  createJwtAuthenticatedCallerPrincipal,
} from "#channel/auth/token-claims.js";
import { isBlockedDestinationHost, isLoopbackHostname } from "#shared/network-address.js";
import { isVercelOidcIssuer } from "#shared/vercel-project.js";
import type {
  ResolvedOidcAuthStrategy,
  RouteStrategyAuthenticationResult,
} from "#channel/auth/types.js";

const OIDC_DISCOVERY_TIMEOUT_MS = 10_000;
const MAX_OIDC_DISCOVERY_BYTES = 64 * 1024;

const oidcDiscoveryDocumentSchema = z
  .object({
    issuer: z.string(),
    jwks_uri: z.string().url(),
  })
  .passthrough();
const oidcDiscoveryDocumentCache = new Map<
  string,
  Promise<z.output<typeof oidcDiscoveryDocumentSchema>>
>();
const oidcJwksCache = new Map<string, ReturnType<typeof createRemoteJWKSet>>();

export async function authenticateOidcStrategy(input: {
  readonly token: string;
  readonly strategy: ResolvedOidcAuthStrategy;
}): Promise<RouteStrategyAuthenticationResult> {
  if (unverifiedIssuer(input.token) !== input.strategy.issuer) return { kind: "not-authenticated" };
  let remoteJwks: ReturnType<typeof createRemoteJWKSet>;

  try {
    remoteJwks = await getOidcRemoteJwks(input.strategy);
  } catch (error) {
    return {
      kind: "misconfigured",
      message: `Failed to load OIDC discovery metadata. ${error instanceof Error ? error.message : "Unknown discovery failure."}`,
    };
  }

  try {
    const verified = await jwtVerify(input.token, remoteJwks, {
      audience: [...input.strategy.audiences],
      clockTolerance: input.strategy.clockSkewSeconds,
      issuer: input.strategy.issuer,
    });

    const hasExternalSubject =
      input.strategy.acceptCurrentVercelProject &&
      isVercelOidcIssuer(input.strategy.issuer) &&
      verified.payload.external_sub !== undefined;
    if (hasExternalSubject) {
      if (
        typeof verified.payload.external_sub !== "string" ||
        verified.payload.external_sub.length === 0 ||
        !currentVercelProjectMatches({ payload: verified.payload, strategy: input.strategy }) ||
        !currentVercelEnvironmentMatches({ payload: verified.payload, strategy: input.strategy })
      ) {
        return {
          kind: "caller-not-allowed",
        };
      }

      return {
        kind: "authenticated",
        principal: createJwtAuthenticatedCallerPrincipal({
          authenticator: "oidc",
          issuerClaims: ["external_iss", "connector_id"],
          payload: verified.payload,
          principalType: "user",
          subjectClaim: "external_sub",
        }),
      };
    }

    const hasDevelopmentUserSubject =
      input.strategy.acceptCurrentVercelProject &&
      isVercelOidcIssuer(input.strategy.issuer) &&
      verified.payload.user_id !== undefined;
    if (hasDevelopmentUserSubject) {
      if (
        typeof verified.payload.user_id !== "string" ||
        verified.payload.user_id.length === 0 ||
        verified.payload.environment !== "development" ||
        !currentVercelProjectMatches({ payload: verified.payload, strategy: input.strategy })
      ) {
        return {
          kind: "caller-not-allowed",
        };
      }

      if (
        currentVercelEnvironmentMatches({ payload: verified.payload, strategy: input.strategy })
      ) {
        return {
          kind: "authenticated",
          principal: createJwtAuthenticatedCallerPrincipal({
            authenticator: "oidc",
            payload: verified.payload,
            principalType: "user",
            subjectClaim: "user_id",
          }),
        };
      }
    }

    if (typeof verified.payload.sub !== "string" || verified.payload.sub.length === 0) {
      return {
        kind: "not-authenticated",
      };
    }

    const isCurrentProjectToken =
      input.strategy.acceptCurrentVercelProject &&
      isCurrentVercelProjectToken({
        issuer: input.strategy.issuer,
        payload: verified.payload,
        strategy: input.strategy,
      });
    const isCurrentVercelRuntimeToken =
      isCurrentProjectToken &&
      isCurrentVercelEnvironmentToken({ payload: verified.payload, strategy: input.strategy });

    if (
      !isCurrentProjectToken &&
      !areTokenClaimMatchersSatisfied(verified.payload, input.strategy)
    ) {
      return {
        kind: "caller-not-allowed",
      };
    }

    return {
      kind: "authenticated",
      principal: createJwtAuthenticatedCallerPrincipal({
        authenticator: "oidc",
        payload: verified.payload,
        principalType: isCurrentVercelRuntimeToken ? "runtime" : "service",
      }),
    };
  } catch {
    return {
      kind: "not-authenticated",
    };
  }
}

function unverifiedIssuer(token: string): unknown {
  try {
    return decodeJwt(token).iss;
  } catch {
    return undefined;
  }
}

async function getOidcRemoteJwks(
  strategy: ResolvedOidcAuthStrategy,
): Promise<ReturnType<typeof createRemoteJWKSet>> {
  const discoveryDocument = await getOidcDiscoveryDocument(strategy.discoveryUrl, strategy.issuer);
  const existing = oidcJwksCache.get(discoveryDocument.jwks_uri);

  if (existing !== undefined) {
    return existing;
  }

  const remoteJwks = createRemoteJWKSet(new URL(discoveryDocument.jwks_uri), {
    [customFetch]: (url, options) => fetch(url, { ...options, redirect: "error" }),
  });
  oidcJwksCache.set(discoveryDocument.jwks_uri, remoteJwks);

  return remoteJwks;
}

function isLoopbackHttpUrl(rawUrl: string): boolean {
  const parsed = URL.parse(rawUrl);
  return parsed !== null && parsed.protocol === "http:" && isLoopbackHostname(parsed.hostname);
}

function validateOidcEndpointUrl(
  rawUrl: string,
  expectedIssuer: string,
  label: "Discovery URL" | "Discovery jwks_uri",
  configuredDiscoveryUrl?: string,
): URL {
  const url = URL.parse(rawUrl);
  if (url === null) {
    throw new Error(`${label} is not a valid URL.`);
  }
  if (url.username !== "" || url.password !== "") {
    throw new Error(`${label} must not contain credentials.`);
  }

  const allowLoopbackHttp =
    isLoopbackHttpUrl(expectedIssuer) ||
    (configuredDiscoveryUrl !== undefined && isLoopbackHttpUrl(configuredDiscoveryUrl));
  const isAllowedLoopbackHttp =
    allowLoopbackHttp && url.protocol === "http:" && isLoopbackHostname(url.hostname);

  if (url.protocol !== "https:" && !isAllowedLoopbackHttp) {
    throw new Error(`${label} must use https: (received "${url.protocol}").`);
  }

  if (isBlockedDestinationHost(url.hostname, { allowLoopback: allowLoopbackHttp })) {
    throw new Error(`${label} must not target a private or reserved host.`);
  }

  return url;
}

function validateOidcDiscoveryDocument(
  document: z.output<typeof oidcDiscoveryDocumentSchema>,
  expectedIssuer: string,
  configuredDiscoveryUrl?: string,
): z.output<typeof oidcDiscoveryDocumentSchema> {
  if (document.issuer !== expectedIssuer) {
    throw new Error(
      `Discovery issuer "${document.issuer}" does not match expected issuer "${expectedIssuer}".`,
    );
  }

  validateOidcEndpointUrl(
    document.jwks_uri,
    expectedIssuer,
    "Discovery jwks_uri",
    configuredDiscoveryUrl,
  );

  return document;
}

async function getOidcDiscoveryDocument(
  discoveryUrl: string,
  expectedIssuer: string,
): Promise<z.output<typeof oidcDiscoveryDocumentSchema>> {
  const cacheKey = `${expectedIssuer}\0${discoveryUrl}`;
  const cached = oidcDiscoveryDocumentCache.get(cacheKey);

  if (cached !== undefined) {
    return await cached;
  }

  validateOidcEndpointUrl(discoveryUrl, expectedIssuer, "Discovery URL", discoveryUrl);

  const discoveryPromise = fetch(discoveryUrl, {
    headers: {
      accept: "application/json",
    },
    redirect: "error",
    signal: AbortSignal.timeout(OIDC_DISCOVERY_TIMEOUT_MS),
  })
    .then(async (response) => {
      if (!response.ok) {
        throw new Error(`Discovery route returned HTTP ${response.status}.`);
      }

      const bytes = await readBoundedBytes(
        response,
        MAX_OIDC_DISCOVERY_BYTES,
        (limit) => new Error(`Discovery document exceeds maximum size of ${limit} bytes.`),
      );
      const parsed = oidcDiscoveryDocumentSchema.parse(JSON.parse(bytes.toString("utf8")));
      return validateOidcDiscoveryDocument(parsed, expectedIssuer, discoveryUrl);
    })
    .catch((error) => {
      oidcDiscoveryDocumentCache.delete(cacheKey);
      throw error;
    });

  oidcDiscoveryDocumentCache.set(cacheKey, discoveryPromise);

  return await discoveryPromise;
}

function isCurrentVercelProjectToken(input: {
  readonly issuer: string;
  readonly payload: JWTPayload;
  readonly strategy: ResolvedOidcAuthStrategy;
}): boolean {
  if (!isVercelOidcIssuer(input.issuer)) {
    return false;
  }

  const currentProject = input.strategy.currentVercelProject;
  if (currentProject === undefined) {
    return false;
  }

  return (
    typeof input.payload.project_id === "string" &&
    input.payload.project_id === currentProject.projectId
  );
}

function currentVercelProjectMatches(input: {
  readonly payload: JWTPayload;
  readonly strategy: ResolvedOidcAuthStrategy;
}): boolean {
  const currentProject = input.strategy.currentVercelProject;
  if (currentProject === undefined) {
    return false;
  }

  return (
    typeof input.payload.project_id === "string" &&
    input.payload.project_id === currentProject.projectId
  );
}

function isCurrentVercelEnvironmentToken(input: {
  readonly payload: JWTPayload;
  readonly strategy: ResolvedOidcAuthStrategy;
}): boolean {
  const currentEnvironment = input.strategy.currentVercelProject?.environment;
  if (currentEnvironment === undefined || currentEnvironment.length === 0) {
    return false;
  }

  return (
    typeof input.payload.environment === "string" &&
    input.payload.environment === currentEnvironment
  );
}

function currentVercelEnvironmentMatches(input: {
  readonly payload: JWTPayload;
  readonly strategy: ResolvedOidcAuthStrategy;
}): boolean {
  const currentEnvironment = input.strategy.currentVercelProject?.environment;
  if (currentEnvironment === undefined || currentEnvironment.length === 0) {
    return false;
  }

  return (
    typeof input.payload.environment === "string" &&
    input.payload.environment === currentEnvironment
  );
}
