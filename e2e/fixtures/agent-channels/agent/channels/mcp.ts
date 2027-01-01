import { localDev, placeholderAuth, vercelOidc } from "eve/channels/auth";
import { mcpChannel } from "eve/channels/mcp";

const STATUS_CARD_URI = "ui://agent-channels/status-card";
const STATUS_CARD_HTML = "<!doctype html><html><body><main>Status Card</main></body></html>";

export default mcpChannel({
  auth: [vercelOidc(), localDev(), placeholderAuth()],
  agent: {
    meta: {
      agent_update: { "anthropic/requiresUserInteraction": true },
    },
  },
  tools: {
    include: ["confirm_status", "hand_off", "lookup_status"],
    filter: ({ tools }) => tools.filter(({ name }) => name !== "hand_off").map(({ name }) => name),
    meta: {
      confirm_status: {
        ui: { resourceUri: STATUS_CARD_URI, visibility: ["app"] },
      },
      lookup_status: {
        ui: { resourceUri: STATUS_CARD_URI },
      },
    },
  },
  skills: true,
  resources: [
    {
      description: "Interactive card for reviewing item status.",
      meta: {
        ui: {
          csp: {
            resourceDomains: ["https://cdn.example.com"],
          },
          prefersBorder: true,
        },
      },
      name: "Status Card",
      read: () => STATUS_CARD_HTML,
      uri: STATUS_CARD_URI,
    },
  ],
});
