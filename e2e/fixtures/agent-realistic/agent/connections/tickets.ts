import { defineDynamic, defineMcpClientConnection } from "eve/connections";

import {
  LATENCY_MS,
  SERVICE_ID,
  SERVICE_TOKEN,
  previewBypassHeaders,
  selfMcpUrl,
  sleep,
} from "../lib/fixture";

// A remote MCP server that needs a token, standing in for a ticket system: the agent's own MCP
// channel, over HTTP. Resolved per session so the URL is this deployment's, not the build host's.
export default defineDynamic(() =>
  defineMcpClientConnection({
    auth: {
      async getToken() {
        await sleep(LATENCY_MS.token);
        return { expiresAt: Date.now() + 10 * 60_000, token: SERVICE_TOKEN };
      },
    },
    description: "The ticket system: customers' open support tickets.",
    headers: previewBypassHeaders(),
    // One service account behind the token, for every session.
    instanceKey: SERVICE_ID,
    tools: { allow: ["get_ticket"] },
    url: selfMcpUrl(),
  }),
);
