import type { RemoteAgentDefinition } from "#public/definitions/remote-agent.js";

export function isRemoteAgentDefinition(value: unknown): value is RemoteAgentDefinition {
  return (
    value !== null &&
    typeof value === "object" &&
    (value as { readonly kind?: unknown }).kind === "remote"
  );
}
