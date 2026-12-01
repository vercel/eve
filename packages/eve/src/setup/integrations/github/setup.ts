import type { MultiSelectQuestion } from "#setup/ask.js";
import type { VercelProjectReference } from "#setup/project-resolution.js";
import { writeTextFile } from "#setup/scaffold/files.js";
import { deriveSlackConnectorSlug } from "#setup/scaffold/index.js";

import { applyChannelScaffold, renderConnectChannel } from "../shared/recipe.js";
import {
  defineSetupIntegration,
  type SetupApplyContext,
  type SetupPrepareContext,
} from "../types.js";
import { provisionGitHubConnector } from "./connect.js";

export interface GitHubSetupDeps {
  deriveConnectorSlug: typeof deriveSlackConnectorSlug;
  provisionConnector: typeof provisionGitHubConnector;
  writeTextFile: typeof writeTextFile;
}

const defaultDeps: GitHubSetupDeps = {
  deriveConnectorSlug: deriveSlackConnectorSlug,
  provisionConnector: provisionGitHubConnector,
  writeTextFile,
};

const GITHUB_EVENT_OPTIONS = [
  {
    id: "issue_comment",
    label: "New issue and PR comments",
    value: "issue_comment",
    hint: "Reply when a new timeline comment includes `@<bot-name>`.",
  },
  {
    id: "pull_request_review_comment",
    label: "New inline PR review comments",
    value: "pull_request_review_comment",
    hint: "Reply when a new inline review comment includes `@<bot-name>`.",
  },
  { id: "issues", label: "New issues", value: "issues", hint: "Add comments to new issues." },
  {
    id: "pull_request",
    label: "New PRs",
    value: "pull_request",
    hint: "Add comments to new pull requests.",
  },
] as const;

type GitHubWebhookEvent = (typeof GITHUB_EVENT_OPTIONS)[number]["value"];

const githubEventsQuestion: MultiSelectQuestion<GitHubWebhookEvent> = {
  key: "github-events",
  message: "What should this GitHub App respond to?",
  options: GITHUB_EVENT_OPTIONS,
  recommended: ["issue_comment", "pull_request_review_comment"],
  required: true,
  requireSelection: true,
};

function githubChannelContent(
  uid: string,
  appSlug: string,
  events: readonly GitHubWebhookEvent[],
): string {
  const handlers: string[] = [];
  if (events.includes("issues")) {
    handlers.push(
      `  onIssue(ctx, issue) {\n    if (issue.action !== "opened") return null;\n    return { auth: defaultGitHubAuth(ctx) };\n  },`,
    );
  }
  if (events.includes("pull_request")) {
    handlers.push(
      `  onPullRequest(ctx, pullRequest) {\n    if (pullRequest.action !== "opened") return null;\n    return { auth: defaultGitHubAuth(ctx) };\n  },`,
    );
  }
  const base = renderConnectChannel({
    channelName: "githubChannel",
    channelModule: "github",
    credentialsFn: "connectGitHubCredentials",
    uid,
    extraImports: handlers.length > 0 ? "defaultGitHubAuth" : undefined,
    extraFields: [`  botName: ${JSON.stringify(appSlug)},`],
  });
  return handlers.length > 0 ? base.replace("\n});\n", `\n${handlers.join("\n")}\n});\n`) : base;
}

interface GitHubSetupPlan {
  events: readonly GitHubWebhookEvent[];
  project: VercelProjectReference;
  slug: string;
}

export async function prepareGitHubSetup(
  context: SetupPrepareContext,
  deps: GitHubSetupDeps = defaultDeps,
): Promise<GitHubSetupPlan> {
  const events = await context.asker.askMany(githubEventsQuestion);
  const project = await context.resolveVercelProject("GitHub");
  return { events, project, slug: await deps.deriveConnectorSlug(context.appRoot) };
}

export async function applyGitHubSetup(
  plan: GitHubSetupPlan,
  context: SetupApplyContext,
  deps: GitHubSetupDeps = defaultDeps,
) {
  context.presenter.log.info("GitHub App");
  context.presenter.log.info(
    "Vercel Connect creates a GitHub App and routes verified webhooks to your deployed agent.",
  );
  const connector = await deps.provisionConnector({
    log: context.presenter.log,
    events: plan.events,
    project: plan.project,
    projectRoot: context.projectRoot,
    slug: plan.slug,
    signal: context.signal,
  });
  return applyChannelScaffold(context, {
    channelFile: "agent/channels/github.ts",
    content: githubChannelContent(connector.uid, connector.appSlug, plan.events),
    nextSteps: [
      "Deploy the agent, then open the GitHub App in Vercel Connect and install it in the organization or account where you want to use it.",
      `Add @${connector.appSlug} to a new issue, pull request, or review comment to invoke the agent. GitHub may not autocomplete or render the token as a linked mention.`,
    ],
    writeFile: deps.writeTextFile,
  });
}

export const GITHUB_SETUP = defineSetupIntegration({
  kind: "github",
  label: "GitHub",
  hint: "Respond to issues, pull requests, and comments",
  prepare: prepareGitHubSetup,
  apply: applyGitHubSetup,
});
