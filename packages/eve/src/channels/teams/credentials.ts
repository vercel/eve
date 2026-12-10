import type { TeamsAppId } from "#channels/teams/api.js";
import type { TeamsAppPassword } from "#channels/teams/api.js";
import type { TeamsTenantId } from "#channels/teams/api.js";
import type { TeamsTokenProvider } from "#channels/teams/api.js";
import type { TeamsWebhookVerifier } from "#channels/teams/verify.js";

/** Credentials for the Teams channel and its API. */
export interface TeamsChannelCredentials {
  readonly appId?: TeamsAppId;
  readonly appPassword?: TeamsAppPassword;
  readonly tenantId?: TeamsTenantId;
  readonly tokenProvider?: TeamsTokenProvider;
  readonly webhookVerifier?: TeamsWebhookVerifier;
}
