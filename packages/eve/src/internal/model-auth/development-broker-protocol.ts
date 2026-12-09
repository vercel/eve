export const DEVELOPMENT_MODEL_CREDENTIAL_ROUTE = "/eve/v1/dev/internal/model-credential";
export const DEVELOPMENT_MODEL_REJECTED_HEADER = "x-eve-model-rejected-token-sha256";
export const DEVELOPMENT_MODEL_MISSING_CREDENTIAL_REASON = "missing-credentials";
export type DevelopmentModelProvider = "gateway" | "openai" | "anthropic" | "chatgpt";

const GATEWAY_ERROR_MARKER = Symbol.for("vercel.ai.gateway.error");
const MISSING_MODEL_CREDENTIAL_MARKER = Symbol.for("eve.modelAuth.missingCredential");

export function markMissingModelCredential<T extends Error>(error: T): T {
  return Object.assign(error, { [MISSING_MODEL_CREDENTIAL_MARKER]: true });
}

export function isMissingModelCredentialError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    Reflect.get(error, MISSING_MODEL_CREDENTIAL_MARKER) === true
  );
}

export function createGatewayMissingCredentialsError(): Error {
  const error = new Error(
    "AI Gateway authentication failed: no credentials are available. Run /login to connect AI Gateway.",
  );
  error.name = "GatewayAuthenticationError";
  return Object.assign(error, {
    type: "authentication_error",
    statusCode: 401,
    isRetryable: false,
    [GATEWAY_ERROR_MARKER]: true,
    [MISSING_MODEL_CREDENTIAL_MARKER]: true,
  });
}

export interface DevelopmentModelCredential {
  readonly kind: "api-key" | "oauth" | "oidc";
  readonly token: string;
  readonly teamId?: string;
  readonly teamName?: string;
  readonly accountId?: string;
  readonly accountLabel?: string;
}
