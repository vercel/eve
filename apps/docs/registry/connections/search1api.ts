import { connect } from "@vercel/connect/eve";
import { defineMcpClientConnection } from "eve/connections";
import { always } from "eve/tools/approval";

export default defineMcpClientConnection({
  url: "https://mcp.search1api.com/mcp",
  description:
    "Search1API: search the live web and news, crawl pages, map sites, and track trending topics.",
  auth: connect("search1api"),

  // For a single-account Search1API key, replace the auth line above with:
  // headers: () => ({ Authorization: `Bearer ${process.env.SEARCH1API_KEY!}` }),

  approval: always(),
});
