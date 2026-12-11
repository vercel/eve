import { connect } from "@vercel/connect/eve";
import { defineMcpClientConnection } from "eve/connections";

const READ_ONLY_TOOLS = new Set(["docs", "search", "whoami"]);

export default defineMcpClientConnection({
  url: "https://mcp.cloudflare.com/mcp",
  description:
    "Cloudflare: search and call the full Cloudflare API (DNS, Workers, R2, Zero Trust, and more) and search Cloudflare developer docs.",
  auth: connect("cloudflare"),
  approval: ({ toolName }) =>
    READ_ONLY_TOOLS.has(toolName.split("__").pop() ?? toolName)
      ? "not-applicable"
      : "user-approval",
});
