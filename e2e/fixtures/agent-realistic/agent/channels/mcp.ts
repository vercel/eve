import { localDev, vercelOidc } from "eve/channels/auth";
import { mcpChannel } from "eve/channels/mcp";

// What the tickets connection reaches: this agent's own tools, never agent execution.
export default mcpChannel({
  agent: false,
  auth: [vercelOidc(), localDev()],
  tools: true,
});
