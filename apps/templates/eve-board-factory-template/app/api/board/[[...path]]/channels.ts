import { ownRepo } from "../../../../lib/github.ts";
import { channel, slackChannel } from "../../../../lib/project.ts";
import type { ServiceName } from "../../../../agent/lib/services.ts";

// Which repos and Slack channels come into the board, and where. This is the file to edit, and the
// agent edits it when you ask it to onboard a repo. This factory's channels are all under one
// named for its Vercel project: channel("web") is project-factory/web for a project named factory.

export type RepoConfig = {
  /** Board channel for this repo's issues (and PRs unless `prs` overrides it). */
  channel: string;
  /**
   * Opt-in public-repo protections: rate-limits and LLM-triages strangers' issues (fetching the
   * issue body from GitHub rather than dumping it into the board/Slack thread root), runs confirmed
   * bugs in an isolated read-only `public-issue` session, and exposes the host-reviewed
   * `open_autofix_pr` tool on those turns. Omit for private repos.
   */
  public?: boolean;
  /**
   * Where PRs and reviews go: `"all"` (default, same channel), `"board-only"` (`${channel}-prs`,
   * unmirrored so busy PRs don't fill Slack), or `"ignore"`.
   */
  prs?: "all" | "board-only" | "ignore";
};

export type RepoEntry = string | RepoConfig;

export const repoConfig = (entry: RepoEntry): RepoConfig =>
  typeof entry === "string" ? { channel: entry } : entry;

const own = ownRepo();

/**
 * Each repo (`owner/name`, as GitHub writes it) and its board channel (or `RepoConfig`).
 *
 * String shorthand is the default for private repos:
 *   "acme/app": channel("app")
 *
 * Pass a `RepoConfig` object for public repos:
 *   "acme/oss": { channel: channel("oss"), public: true, prs: "board-only" }
 */
export const repoChannels: Record<string, RepoEntry> = own ? { [own]: channel("rsi") } : {};

/** Each Slack channel (a name or an ID) and the board channel it mirrors, both ways. */
export const slackChannels: Record<string, string> = {
  // Where the factory updates itself: its own PRs and issues, and talk about how it works. Named
  // for this factory's Vercel project, #factory-rsi for one named factory.
  [slackChannel("-rsi")]: channel("rsi"),
  // "#web": channel("web"),
};

/**
 * Each board channel and the services (agent/lib/services.ts) its threads reach, with the keys in
 * the Vercel project's env. A thread anywhere else reaches none. Every thread in the channel does,
 * a PR's or an issue's included: give a channel whose repo is public only what a stranger's issue
 * may use.
 */
export const serviceChannels: Record<string, readonly ServiceName[]> = {
  // [channel("web")]: ["stripe"],
};
