import type { StaticConnectionEvents } from "#public/definitions/connections/events.js";
import type { ConnectionAuthDefinition } from "#shared/connection-types.js";
import { normalizeAuthorizationSpec } from "#shared/validate-authorization.js";
import { stampConnectionProtocol } from "#public/definitions/connections/protocol.js";
import {
  connectionDefinitionKey,
  stampDefinitionKey,
} from "#internal/authored-definition/source-identity.js";

/**
 * Public definition for a webhook-only connection authored in `agent/connections/*.ts`.
 *
 * The connection's runtime name is derived from its filename (the slug under `agent/connections/`,
 * without the extension). A connection authored at `agent/connections/stripe.ts` mounts its
 * receiver at `/eve/v1/hooks/stripe` and registers no tools in `eve__search`.
 */
export interface WebhookConnectionDefinition {
  /** Optional human-readable description of the webhook source. */
  readonly description?: string;
  /**
   * Optional auth configuration (such as `connect(...)`) when this webhook connection is backed
   * by a Vercel Connect connector or shares credentials with another surface.
   */
  auth?: ConnectionAuthDefinition;
  /** Static webhook receiver mounted at `/eve/v1/hooks/<connectionName>`. */
  readonly events: StaticConnectionEvents;
}

/**
 * Defines a webhook-only connection for services that have neither an MCP server nor an OpenAPI
 * specification. Export as the default from `agent/connections/<name>.ts`; the file path supplies
 * the connection name and mounts `/eve/v1/hooks/<name>`.
 */
export function defineWebhookConnection(
  definition: WebhookConnectionDefinition,
): WebhookConnectionDefinition {
  if (definition.auth !== undefined && typeof definition.auth !== "function") {
    definition.auth = normalizeAuthorizationSpec(definition.auth, "defineWebhookConnection:");
  }
  stampDefinitionKey(definition, connectionDefinitionKey("", definition.description ?? ""));
  stampConnectionProtocol(definition, "webhook");
  return definition;
}
