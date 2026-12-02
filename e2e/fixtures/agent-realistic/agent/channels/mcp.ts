import { mcpChannel } from "eve/channels/mcp";

import { SERVICE_ID, SERVICE_TOKEN } from "../lib/fixture";

// What the tickets connection reaches: this agent's own tools, for the loopback service only.
export default mcpChannel({
  auth: (request) =>
    request.headers.get("authorization") === `Bearer ${SERVICE_TOKEN}`
      ? {
          attributes: {},
          authenticator: "e2e-fixture",
          principalId: SERVICE_ID,
          principalType: "service",
        }
      : null,
  tools: true,
});
