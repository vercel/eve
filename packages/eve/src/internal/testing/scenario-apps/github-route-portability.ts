import type { ScenarioAppDescriptor } from "#internal/testing/scenario-app.js";

export const GITHUB_ROUTE_PORTABILITY_DESCRIPTOR: ScenarioAppDescriptor = {
  files: {
    "agent/channels/github.ts": `import {
  callGitHubApi,
  githubChannel,
  type GitHubApiRequest,
  type GitHubCheckRunEvent,
  type GitHubCheckSuiteEvent,
  type GitHubWorkflowRunEvent,
} from "eve/channels/github";

const ignore = <T>(_event: T): null => null;
const repoRequest: GitHubApiRequest = {
  credentials: { installationToken: "ghs_test" },
  method: "GET",
  path: "/repos/vercel/eve",
};
export const readRepository = () => callGitHubApi<{ readonly id: number }>(repoRequest);

export default githubChannel({
  botName: "testbot",
  onCheckRun: (_ctx, checkRun) => ignore<GitHubCheckRunEvent>(checkRun),
  onCheckSuite: (_ctx, checkSuite) => ignore<GitHubCheckSuiteEvent>(checkSuite),
  onWorkflowRun: (_ctx, workflowRun) => ignore<GitHubWorkflowRunEvent>(workflowRun),
});
`,
  },
  name: "github-route-portability",
};
