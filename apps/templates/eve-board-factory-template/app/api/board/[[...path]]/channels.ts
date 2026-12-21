import { ownRepo } from "../../../../lib/github.ts";
import { channel, slackChannel } from "../../../../lib/project.ts";
import type { ServiceName } from "../../../../agent/lib/services.ts";

// Which repos and Slack channels come into the board, and where. This is the file to edit, and the
// agent edits it when you ask it to onboard a repo. This factory's channels are all under one
// named for its Vercel project: channel("web") is project-factory/web for a project named factory.

const own = ownRepo();

// Optional issue-only repos. Each gets a dedicated channel and a read-only sandbox.
// Enable autofix only after securing CI and previews for app-authored branches.
export type IssueRepo = {
  repo: string;
  channel: string;
  autofix?: boolean;
  slack?: string;
  hosts?: string[];
};
export const issueRepos: IssueRepo[] = [
  // { repo: "acme/web", channel: channel("web"), slack: "C0123456789", hosts: ["registry.npmjs.org"] },
];

/** Each repo (`owner/name`, as GitHub writes it) and the board channel its PRs and issues come into: one per repo. */
export const repoChannels: Record<string, string> = own ? { [own]: channel("rsi") } : {};

/** Each Slack channel (a name or an ID) and the board channel it mirrors, both ways. */
export const slackChannels: Record<string, string> = {
  // Where the factory updates itself: its own PRs and issues, and talk about how it works. Named
  // for this factory's Vercel project, #factory-rsi for one named factory.
  [slackChannel("-rsi")]: channel("rsi"),
  // "#web": channel("web"),
};

for (const entry of issueRepos) {
  if (
    Object.keys(repoChannels).some((repo) => repo.toLowerCase() === entry.repo.toLowerCase()) ||
    Object.values(repoChannels).includes(entry.channel) ||
    Object.values(slackChannels).includes(entry.channel) ||
    (entry.slack &&
      (!/^C[A-Z0-9]+$/.test(entry.slack) || Object.hasOwn(slackChannels, entry.slack)))
  ) {
    throw new Error(
      `Use a separate repository, board channel and Slack channel ID for ${entry.repo}`,
    );
  }
  repoChannels[entry.repo] = entry.channel;
  if (entry.slack) slackChannels[entry.slack] = entry.channel;
}

/**
 * Each board channel and the services (agent/lib/services.ts) its threads reach, with the keys in
 * the Vercel project's env. A thread anywhere else reaches none. Every thread in the channel does,
 * a PR's or an issue's included: give a channel whose repo is public only what a stranger's issue
 * may use.
 */
export const serviceChannels: Record<string, readonly ServiceName[]> = {
  // [channel("web")]: ["stripe"],
};
