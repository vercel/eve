import { connect } from "@vercel/connect/eve";
import { defineMcpClientConnection } from "eve/connections";

export default defineMcpClientConnection({
  url: "https://mcp.exa.ai/mcp?tools=web_search_exa,web_fetch_exa",
  description: "Exa: search the web and fetch page content through Exa's hosted MCP server.",
  auth: connect("exa"),

  // For a single-account Exa API key, replace the auth line above with:
  // headers: () => ({ "x-api-key": process.env.EXA_API_KEY! }),

  tools: { allow: ["web_search_exa", "web_fetch_exa"] },
});
