import { connect } from "@vercel/connect/eve";
import { defineMcpClientConnection } from "eve/connections";
import { always } from "eve/tools/approval";

export default defineMcpClientConnection({
  url: "https://api.specstream.ai/mcp",
  description: "SpecStream: search the live web and read pages as markdown.",
  auth: connect("specstream"),

  // For a single-account SpecStream API key, replace the auth line above with:
  // headers: () => ({ Authorization: `Bearer ${process.env.SPECSTREAM_API_KEY!}` }),

  approval: always(),
});
