import { importJWK, jwtVerify, type JWTPayload } from "#compiled/jose/index.js";
import { createLogger } from "#internal/logging.js";
import { asArray, asRecord, asString } from "#public/channels/shared/json.js";
import { verifyWebhookRequest } from "#public/channels/shared/verify.js";
import {
  resolveTeamsAppId,
  type TeamsAppId,
  type TeamsFetch,
} from "#public/channels/teams/protocol.js";
import { isObject } from "#shared/guards.js";

const log = createLogger("teams.verify");
const OPENID_URL = "https://login.botframework.com/v1/.well-known/openidconfiguration";

/**
 * Caller-supplied inbound webhook verifier. Replaces Bot Connector JWT
 * verification when a trusted integration authenticates forwarded requests
 * before they reach eve.
 *
 * Return a falsy value to reject the request (verification throws), a string
 * to accept and use that string as the verified body, or any other truthy
 * value to accept and keep the original request body.
 */
export type TeamsWebhookVerifier = (request: Request, body: string) => unknown | Promise<unknown>;

export interface TeamsJwtVerifyOptions {
  readonly appId?: TeamsAppId;
  readonly fetch?: TeamsFetch;
  readonly jwksUrl?: string;
  readonly maxSkewSeconds?: number;
  readonly openIdMetadataUrl?: string;
}

export interface TeamsVerifyOptions extends TeamsJwtVerifyOptions {
  readonly webhookVerifier?: TeamsWebhookVerifier;
}

export interface VerifiedTeamsRequest {
  readonly body: string;
  readonly serviceUrl?: string;
}

export async function verifyTeamsRequest(
  request: Request,
  options: TeamsVerifyOptions,
): Promise<VerifiedTeamsRequest> {
  let serviceUrl: string | undefined;
  const body = await verifyWebhookRequest(request, {
    channelName: "teamsChannel",
    webhookVerifier: options.webhookVerifier,
    async verifyNative(req) {
      const [scheme, token] = (req.headers.get("authorization") ?? "").split(/\s+/, 2);
      if (scheme?.toLowerCase() !== "bearer" || !token) {
        throw new Error("teamsChannel: inbound request missing bearer token.");
      }
      const claims = await verifyTeamsJwt(token, options);
      if (typeof claims.serviceurl !== "string") {
        throw new Error("teamsChannel: verified token is missing its service URL claim.");
      }
      serviceUrl = claims.serviceurl;
    },
  });
  return serviceUrl !== undefined ? { body, serviceUrl } : { body };
}

export async function verifyTeamsJwt(
  token: string,
  options: TeamsJwtVerifyOptions,
): Promise<JWTPayload> {
  const appId = await resolveTeamsAppId(options.appId);
  const apiFetch = options.fetch ?? fetch;
  let jwksUrl = options.jwksUrl;
  if (!jwksUrl) {
    const metadata = await fetchJson(
      options.openIdMetadataUrl ?? OPENID_URL,
      apiFetch,
      "Teams OpenID metadata",
    );
    jwksUrl = asString(metadata.jwks_uri);
    if (!jwksUrl) throw new Error("Teams OpenID metadata response is missing jwks_uri.");
  }
  const keys = asArray((await fetchJson(jwksUrl, apiFetch, "Teams JWKS")).keys)?.filter(isObject);
  if (!keys) throw new Error("Teams JWKS response is malformed.");

  const result = await jwtVerify(
    token,
    async (header: Record<string, unknown>) => {
      const kid = asString(header.kid);
      const x5t = asString(header.x5t);
      const selected =
        keys.find(
          (k) => (kid !== undefined && k.kid === kid) || (x5t !== undefined && k.x5t === x5t),
        ) ?? (keys.length === 1 ? keys[0] : undefined);
      if (!selected) {
        log.debug("Teams JWT key not found", { kid, x5t });
        throw new Error("teamsChannel: inbound JWT key was not found in JWKS.");
      }
      return importJWK(selected, "RS256");
    },
    {
      algorithms: ["RS256"],
      audience: appId,
      clockTolerance: options.maxSkewSeconds ?? 300,
      issuer: "https://api.botframework.com",
    },
  );
  return result.payload;
}

async function fetchJson(
  url: string,
  apiFetch: TeamsFetch,
  label: string,
): Promise<Record<string, unknown>> {
  const res = await apiFetch(url, { headers: { accept: "application/json" } });
  if (!res.ok) throw new Error(`${label} route returned HTTP ${res.status}.`);
  const body = asRecord(await res.json());
  if (!body) throw new Error(`${label} response is malformed.`);
  return body;
}
