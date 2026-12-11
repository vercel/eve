import { connect } from "@vercel/connect/eve";
import { defineMcpClientConnection } from "eve/connections";

const READ_ONLY_TOOLS = new Set([
  "fireflies_fetch",
  "fireflies_get_active_meetings",
  "fireflies_get_analytics",
  "fireflies_get_channel",
  "fireflies_get_rule_executions",
  "fireflies_get_soundbites",
  "fireflies_get_summary",
  "fireflies_get_transcript",
  "fireflies_get_transcript_parts",
  "fireflies_get_transcripts",
  "fireflies_get_user",
  "fireflies_get_user_contacts",
  "fireflies_get_usergroups",
  "fireflies_list_channels",
  "fireflies_open_app",
  "fireflies_search",
  "fireflies_show_meeting",
  "fred_session_attachments",
  "fred_session_events",
  "fred_session_gather",
  "fred_session_search",
]);

export default defineMcpClientConnection({
  url: "https://api.fireflies.ai/mcp",
  description:
    "Fireflies: search meetings and read transcripts, summaries, action items, soundbites, and meeting analytics.",
  auth: connect("fireflies"),
  approval: ({ toolName }) =>
    READ_ONLY_TOOLS.has(toolName.split("__").pop() ?? toolName)
      ? "not-applicable"
      : "user-approval",
});
