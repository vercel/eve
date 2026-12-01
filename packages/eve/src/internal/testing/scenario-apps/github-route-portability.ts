import type { ScenarioAppDescriptor } from "#internal/testing/scenario-app.js";

export const GITHUB_ROUTE_PORTABILITY_DESCRIPTOR: ScenarioAppDescriptor = {
  files: {
    "agent/channels/github.ts": `import {
  githubChannel,
  type GitHubCheckRunEvent,
  type GitHubCheckSuiteEvent,
  type GitHubCommitStatusEvent,
  type GitHubWorkflowRunEvent,
} from "eve/channels/github";

const ignore = <T>(_event: T): null => null;

export default githubChannel({
  botName: "testbot",
  onCheckRun: (_ctx, checkRun) => ignore<GitHubCheckRunEvent>(checkRun),
  onCheckSuite: (_ctx, checkSuite) => ignore<GitHubCheckSuiteEvent>(checkSuite),
  onStatus: (_ctx, status) => ignore<GitHubCommitStatusEvent>(status),
  onWorkflowRun: (_ctx, workflowRun) => ignore<GitHubWorkflowRunEvent>(workflowRun),
});
`,
  },
  name: "github-route-portability",
};
