import { defineMcpClientConnection } from "eve/connections";

const apiKey = process.env.PARALLEL_API_KEY;

export default defineMcpClientConnection({
  url: "https://mcp.parallel.ai/mcp?tools=web_search,web_fetch",
  description:
    "Parallel: search the web and fetch page content as LLM-ready excerpts or full Markdown.",
  auth: apiKey ? { getToken: async () => ({ token: apiKey }) } : undefined,
  tools: { allow: ["web_search", "web_fetch"] },
});
