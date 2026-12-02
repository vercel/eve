export const DEVELOPMENT_MODEL_CREDENTIAL_ROUTE = "/eve/v1/dev/internal/model-credential";
export const DEVELOPMENT_MODEL_REJECTED_HEADER = "x-eve-model-rejected-token-sha256";
export type DevelopmentModelProvider = "gateway" | "openai" | "anthropic" | "chatgpt";

export function developmentBrokerUnavailableMessage(provider: DevelopmentModelProvider): string {
  return provider === "gateway"
    ? "AI Gateway authentication failed: no credentials are available. Run /login to connect AI Gateway."
    : "The model connection is unavailable. Run /login to reconnect.";
}

export interface DevelopmentModelCredential {
  readonly kind: "api-key" | "oauth" | "oidc";
  readonly token: string;
  readonly teamId?: string;
  readonly teamName?: string;
  readonly accountId?: string;
  readonly accountLabel?: string;
}
