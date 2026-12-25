/** Board channel that holds one thread per goal. Its watch wakes the agent in each thread. */
export const GOALS_CHANNEL = process.env.GOALS_CHANNEL?.trim() || "goals";

/** Vercel Connect Slack connector UID. */
export const SLACK_CONNECTOR = process.env.SLACK_CONNECTOR?.trim() || "slack/goals";

/** Vercel Connect GitHub App connector, shared by the GitHub channel and `git__gh`. */
export const GITHUB_CONNECTOR = process.env.GITHUB_CONNECTOR?.trim() || "github/goals";

/** Optional. Limits GitHub access and subscriptions to repositories this account owns. */
export const GITHUB_ORG = process.env.GITHUB_ORG?.trim().toLowerCase() || undefined;

/** Model spend in US dollars a goal thread may use before a person approves more. */
export const GOAL_BUDGET_USD = Number(process.env.GOAL_BUDGET_USD ?? "20");
