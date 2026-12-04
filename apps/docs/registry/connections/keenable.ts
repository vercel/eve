import { connect } from "@vercel/connect/eve";
import { defineMcpClientConnection } from "eve/connections";

export default defineMcpClientConnection({
  url: "https://api.keenable.ai/mcp",
  description: "Keenable: search the web and fetch pages as clean markdown.",
  auth: connect("keenable"),

  // For a single-key setup without Vercel Connect, switch the URL to
  // "https://api.keenable.ai/mcp-public" and replace auth above with:
  // headers: () => ({ "X-Keenable-Title": "eve", "X-API-Key": process.env.KEENABLE_API_KEY! }),

  tools: { allow: ["search_web_pages", "fetch_page_content"] },
});
