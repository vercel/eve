import { connect } from "@vercel/connect/eve";
import { defineMcpClientConnection } from "eve/connections";

const READ_ONLY_TOOLS = new Set([
  "get-call-recording",
  "get-email-content",
  "get-note-body",
  "get-records-by-ids",
  "get-view",
  "list-activities",
  "list-activity-attribute-definitions",
  "list-activity-records",
  "list-attribute-definitions",
  "list-comment-replies",
  "list-comments",
  "list-list-attribute-definitions",
  "list-lists",
  "list-objects",
  "list-records",
  "list-records-in-list",
  "list-tasks",
  "list-views",
  "list-workspace-members",
  "list-workspace-teams",
  "query-particle-sql",
  "run-basic-report",
  "search-call-recordings-by-metadata",
  "search-emails-by-metadata",
  "search-meetings",
  "search-notes-by-metadata",
  "search-records",
  "semantic-search-call-recordings",
  "semantic-search-emails",
  "semantic-search-notes",
  "whoami",
]);

export default defineMcpClientConnection({
  url: "https://mcp.attio.com/mcp",
  description:
    "Attio CRM: search and update people, companies, deals, lists, notes, tasks, meetings, and call recordings.",
  auth: connect("attio"),
  approval: ({ toolName }) =>
    READ_ONLY_TOOLS.has(toolName.split("__").pop() ?? toolName)
      ? "not-applicable"
      : "user-approval",
});
