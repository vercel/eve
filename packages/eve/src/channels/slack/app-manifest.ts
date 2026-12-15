import type { AppsManifestCreateArguments } from "@slack/web-api";

import type { JsonObject } from "#shared/json.js";

const SLACK_APP_MANIFEST_TYPE = "https://docs.slack.dev/reference/app-manifest/";

interface SlackAppManifestBuildDefinition {
  readonly build: (channelName: string) => JsonObject;
}

export function defineSlackAppManifest(input: {
  readonly botName?: string;
  readonly codeChannels?: boolean;
  readonly users?: boolean;
  readonly userEmails?: boolean;
}): SlackAppManifestBuildDefinition {
  return {
    build(channelName) {
      const name = (input.botName ?? channelName).slice(0, 35);
      const botScopes = [
        "app_mentions:read" as const,
        "channels:history" as const,
        "chat:write" as const,
        "groups:history" as const,
        "im:history" as const,
        "mpim:history" as const,
        ...(input.users === true ? (["users:read"] as const) : []),
        ...(input.users === true && input.userEmails === true
          ? (["users:read.email"] as const)
          : []),
      ];
      const baseManifest = {
        $type: SLACK_APP_MANIFEST_TYPE,
        display_information: { name },
        features: {
          app_home: {
            home_tab_enabled: false,
            messages_tab_enabled: true,
            messages_tab_read_only_enabled: false,
          },
          bot_user: { display_name: name },
        },
        oauth_config: { scopes: { bot: botScopes } },
        settings: {
          event_subscriptions: {
            bot_events: [
              "app_mention",
              "message.channels",
              "message.groups",
              "message.im",
              "message.mpim",
            ],
          },
          org_deploy_enabled: false,
          socket_mode_enabled: false,
          token_rotation_enabled: false,
        },
      } satisfies AppsManifestCreateArguments["manifest"];
      const manifest = withAgentSessionEvents(baseManifest);
      return input.codeChannels === true ? withCodeChannels(manifest) : manifest;
    },
  };
}

interface SlackManifestShape {
  readonly features: object;
  readonly oauth_config: { readonly scopes: { readonly bot: readonly string[] } };
  readonly settings: { readonly event_subscriptions: { readonly bot_events: readonly string[] } };
}

function withAgentSessionEvents(manifest: SlackManifestShape): SlackManifestShape & JsonObject {
  return {
    ...manifest,
    settings: {
      ...manifest.settings,
      event_subscriptions: {
        bot_events: ["agent_session_stopped", ...manifest.settings.event_subscriptions.bot_events],
      },
    },
  } as SlackManifestShape & JsonObject;
}

function withCodeChannels(manifest: SlackManifestShape): JsonObject {
  return {
    ...manifest,
    features: { ...manifest.features, code_channels: { enabled: true } },
    oauth_config: {
      scopes: {
        bot: [
          ...manifest.oauth_config.scopes.bot,
          "channels:read",
          "code_channels:manage",
          "groups:read",
          "im:read",
          "mpim:read",
        ],
      },
    },
    settings: {
      ...manifest.settings,
      event_subscriptions: {
        bot_events: [...manifest.settings.event_subscriptions.bot_events, "message.session"],
      },
    },
  } as JsonObject;
}
