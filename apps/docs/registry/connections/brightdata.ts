import { connect } from "@vercel/connect/eve";
import { defineMcpClientConnection } from "eve/connections";

export default defineMcpClientConnection({
  url: "https://mcp.brightdata.com/mcp?tools=search_engine,web_fetch",
  description:
    "Bright Data: search Google and Bing and fetch any public web page as Markdown, text, or HTML.",
  auth: connect("brightdata"),
  tools: { allow: ["search_engine", "web_fetch"] },
});
