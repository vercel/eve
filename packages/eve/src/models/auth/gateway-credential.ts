import { getVercelOidcToken } from "#compiled/@vercel/oidc/index.js";
import { isErrnoCode } from "#shared/guards.js";
import { MODEL_CONNECTION_ENV } from "#shared/model-helper.js";
import { resolveModelApiKey } from "./api-key.js";
import { readVercelCliConnection, refreshVercelCliConnection } from "./vercel-cli.js";
import { resolveVercelSession } from "./vercel.js";
import {
  createGatewayMissingCredentialsError,
  isMissingModelCredentialError,
  type DevelopmentModelCredential,
} from "./development-broker-protocol.js";

const MISSING_VERCEL_OIDC_ERROR =
  /Unable to find project root directory|project\.json not found|No project specified|Expected a string-valued projectId property|No authentication found|No existing credentials found|Unable to find (?:a usable )?Vercel CLI|The Vercel OIDC token file is empty|Token refresh only supported in node server environments/i;

function isMissingVercelOidcError(error: unknown): boolean {
  if (isErrnoCode(error, "ENOENT")) return true;
  return error instanceof Error && MISSING_VERCEL_OIDC_ERROR.test(error.message);
}

function rethrowMissingGatewayCredentials(error: unknown): never {
  if (isMissingModelCredentialError(error)) throw createGatewayMissingCredentialsError();
  throw error;
}

export async function resolveGatewayModelCredential(
  rejectedToken?: string,
): Promise<DevelopmentModelCredential> {
  const selected = process.env[MODEL_CONNECTION_ENV];
  if (selected === "vercel" || selected === "vercel-cli") {
    if (selected === "vercel-cli" && rejectedToken) await refreshVercelCliConnection();
    const session =
      selected === "vercel"
        ? await resolveVercelSession(rejectedToken).catch(rethrowMissingGatewayCredentials)
        : await readVercelCliConnection();
    if (!session) throw createGatewayMissingCredentialsError();
    return {
      kind: "oauth",
      token: "accessToken" in session ? session.accessToken : session.token,
      teamId: process.env.EVE_MODEL_TEAM ?? session.teamId,
      teamName:
        process.env.EVE_MODEL_TEAM_NAME ??
        ("teamName" in session ? session.teamName : session.teamId),
    };
  }
  if (selected === "ai-gateway-key")
    return {
      kind: "api-key",
      token: await resolveModelApiKey("ai-gateway-key").catch(rethrowMissingGatewayCredentials),
    };
  if (selected !== "ai-gateway-project" && process.env.AI_GATEWAY_API_KEY?.trim())
    return { kind: "api-key", token: process.env.AI_GATEWAY_API_KEY };
  return {
    kind: "oidc",
    token: await getVercelOidcToken().catch((error: unknown) => {
      if (isMissingVercelOidcError(error)) throw createGatewayMissingCredentialsError();
      throw error;
    }),
  };
}
