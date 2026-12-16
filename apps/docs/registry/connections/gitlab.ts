import { connect } from "@vercel/connect/eve";
import { defineMcpClientConnection } from "eve/connections";

export default defineMcpClientConnection({
  url: "https://gitlab.com/api/v4/mcp",
  description:
    "GitLab: search and manage projects, work items, merge requests, repositories, and CI/CD pipelines.",
  auth: connect("gitlab"),
  approval: ({ toolAnnotations }) =>
    toolAnnotations?.readOnlyHint === true && toolAnnotations.destructiveHint !== true
      ? "not-applicable"
      : "user-approval",
});
