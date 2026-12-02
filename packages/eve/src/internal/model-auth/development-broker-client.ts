import { createHash } from "node:crypto";
import { isEveDevEnvironment } from "#internal/application/dev-environment.js";
import { isLoopbackHostname } from "#shared/network-address.js";
import {
  DEVELOPMENT_WORKFLOW_SECRET_ENV,
  DEVELOPMENT_WORKFLOW_TRANSPORT_HEADER,
} from "#internal/application/dev-transport.js";
import { authJson } from "./vercel.js";
import {
  DEVELOPMENT_MODEL_CREDENTIAL_ROUTE,
  DEVELOPMENT_MODEL_REJECTED_HEADER,
  developmentBrokerUnavailableMessage,
  type DevelopmentModelCredential,
  type DevelopmentModelProvider,
} from "./development-broker-protocol.js";

const GATEWAY_ERROR_MARKER = Symbol.for("vercel.ai.gateway.error");
const GATEWAY_AUTH_ERROR_MARKER = Symbol.for("vercel.ai.gateway.error.GatewayAuthenticationError");

function createGatewayMissingCredentialsError(): Error {
  const error = new Error(developmentBrokerUnavailableMessage("gateway"));
  error.name = "GatewayAuthenticationError";
  return Object.assign(error, {
    type: "authentication_error",
    statusCode: 401,
    isRetryable: false,
    [GATEWAY_ERROR_MARKER]: true,
    [GATEWAY_AUTH_ERROR_MARKER]: true,
  });
}

export function developmentModelBrokerAvailable(): boolean {
  return (
    isEveDevEnvironment() &&
    Boolean(process.env.EVE_DEV_CONTROL_URL && process.env[DEVELOPMENT_WORKFLOW_SECRET_ENV])
  );
}

export async function readDevelopmentModelCredential(
  provider: DevelopmentModelProvider,
  rejectedToken?: string,
  signal?: AbortSignal | null,
): Promise<DevelopmentModelCredential | undefined> {
  if (!developmentModelBrokerAvailable()) return undefined;
  const url = new URL(DEVELOPMENT_MODEL_CREDENTIAL_ROUTE, process.env.EVE_DEV_CONTROL_URL);
  if (!isLoopbackHostname(url.hostname) || url.protocol !== "http:" || url.username || url.password)
    throw new Error("The local model connection is unavailable. Restart eve dev.");
  url.searchParams.set("provider", provider);
  const headers: Record<string, string> = {
    [DEVELOPMENT_WORKFLOW_TRANSPORT_HEADER]: process.env[DEVELOPMENT_WORKFLOW_SECRET_ENV]!,
  };
  if (rejectedToken)
    headers[DEVELOPMENT_MODEL_REJECTED_HEADER] = createHash("sha256")
      .update(rejectedToken)
      .digest("hex");
  const value = await authJson(url.href, { headers, signal }, 256_000, 75_000);
  if (
    typeof value.token !== "string" ||
    !value.token ||
    !["api-key", "oauth", "oidc"].includes(String(value.kind))
  ) {
    if (provider === "gateway") throw createGatewayMissingCredentialsError();
    throw new Error(developmentBrokerUnavailableMessage(provider));
  }
  return {
    kind: value.kind as DevelopmentModelCredential["kind"],
    token: value.token,
    ...(typeof value.teamId === "string" && { teamId: value.teamId }),
    ...(typeof value.teamName === "string" && { teamName: value.teamName }),
    ...(typeof value.accountId === "string" && { accountId: value.accountId }),
    ...(typeof value.accountLabel === "string" && { accountLabel: value.accountLabel }),
  };
}
