import { defineExtension } from "eve/extension";
import { z } from "zod";

import type {
  GitHubAppAuthorizeRequest,
  GitHubAttribution,
  GitHubAuthorize,
  GitHubConfig,
  GitHubUserAuthorizeRequest,
} from "./lib/github-shell.ts";

export type { GitHubLeaseRule } from "./lib/github-shell.ts";
export type { GitHubCoAuthor } from "./lib/github-shell.ts";
export type {
  GitHubAppAuthorizeRequest,
  GitHubAuthorize,
  GitHubAuthorizeRequest,
  GitHubUserAuthorizeRequest,
} from "./lib/github-shell.ts";
/**
 * Callback that installs GitHub credential header rules into the sandbox's network policy for one command, then receives `null` to remove them.
 * It must preserve the consumer's other network rules.
 */
export type GitHubLeaseBroker = GitHubConfig["broker"];
export type { GitHubAttribution } from "./lib/github-shell.ts";

const fn = <T>() => z.custom<T>((value) => typeof value === "function");

const githubBase = {
  connector: z.string().min(1),
  broker: fn<GitHubLeaseBroker>(),
  attribution: fn<GitHubAttribution>().optional(),
};

/**
 * Adds GitHub support to an agent: GitHub instructions and a `pr` skill.
 * With `github` config, it also adds the Connect-brokered `gh` tool and signed commits; without it, the agent uses the `gh` and `git` CLIs from its own shell.
 */
export default defineExtension({
  config: z.object({
    github: z
      .discriminatedUnion("principalType", [
        z.object({
          ...githubBase,
          authorize: fn<GitHubAuthorize<GitHubAppAuthorizeRequest>>(),
          permissions: z.array(z.string().min(1)).min(1).optional(),
          principalType: z.literal("app"),
        }),
        z.object({
          ...githubBase,
          authorize: fn<GitHubAuthorize<GitHubUserAuthorizeRequest>>(),
          principalType: z.literal("user"),
        }),
      ])
      .optional(),
  }),
});
