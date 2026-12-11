import { connect } from "@vercel/connect/eve";
import { defineMcpClientConnection } from "eve/connections";

const READ_ONLY_TOOLS = new Set([
  "atlassianUserInfo",
  "discover",
  "executeRead",
  "getAccessibleAtlassianResources",
  "getConfluenceContent",
  "getJiraIssue",
  "getLoomObjectsContent",
  "getTeamworkGraphObject",
  "searchConfluence",
  "searchJiraIssuesUsingJql",
]);

export default defineMcpClientConnection({
  url: "https://mcp.atlassian.com/v2/mcp",
  description:
    "Jira and Confluence: search, read, create, and update work items and pages through Atlassian's remote MCP server.",
  auth: connect("jira"),
  approval: ({ toolName }) =>
    READ_ONLY_TOOLS.has(toolName.split("__").pop() ?? toolName)
      ? "not-applicable"
      : "user-approval",
});
