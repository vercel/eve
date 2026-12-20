import { defineExtension } from "eve/extension";
import { z } from "zod";

type StandardConfigSchema<Input, Output = Input> = {
  readonly "~standard": {
    readonly version: 1;
    readonly vendor: string;
    readonly validate: (value: unknown) =>
      | { readonly value: Output; readonly issues?: undefined }
      | {
          readonly issues: ReadonlyArray<{
            readonly message: string;
            readonly path?: ReadonlyArray<PropertyKey | { readonly key: PropertyKey }> | undefined;
          }>;
        }
      | Promise<
          | { readonly value: Output; readonly issues?: undefined }
          | {
              readonly issues: ReadonlyArray<{
                readonly message: string;
                readonly path?:
                  | ReadonlyArray<PropertyKey | { readonly key: PropertyKey }>
                  | undefined;
              }>;
            }
        >;
    readonly types?: { readonly input: Input; readonly output: Output } | undefined;
  };
};

interface GitExtensionConfig {
  /**
   * Connect-brokered GitHub access. When set, the extension contributes the
   * authenticated `gh` tool and the signed-commit pull request workflow.
   * Without it, agents use the `gh` and `git` CLIs from their own shell.
   * `principalType` selects whose token runs commands and what `authorize`
   * receives.
   */
  readonly github?:
    | {
        readonly connector: string;
        readonly broker: GitHubLeaseBroker;
        /**
         * Resolves the person each turn publishes for. Their `Co-authored-by`
         * trailer ends signed commits, pull requests, and (when `commentFooter` is
         * omitted) comments and reviews; when `commentFooter` is set, it ends
         * comments, reviews, and review replies instead.
         */
        readonly attribution?: GitHubAttribution | undefined;
        /**
         * The agent's only GitHub access control. Called before each `gh`
         * command with the parsed argv, the caller, the declared owner and
         * repository, and the installation token. Return `true` to run it.
         */
        readonly authorize: GitHubAuthorize<GitHubAppAuthorizeRequest>;
        /**
         * Installation permissions each minted token carries, such as
         * `"contents:write"`. Omit it for every permission the App holds.
         */
        readonly permissions?: string[] | undefined;
        /** `"app"` mints GitHub App installation tokens. */
        readonly principalType: "app";
      }
    | {
        readonly connector: string;
        readonly broker: GitHubLeaseBroker;
        /**
         * Resolves the person each turn publishes for. Their `Co-authored-by`
         * trailer ends signed commits, pull requests, and (when `commentFooter` is
         * omitted) comments and reviews; when `commentFooter` is set, it ends
         * comments, reviews, and review replies instead.
         */
        readonly attribution?: GitHubAttribution | undefined;
        /**
         * The agent's only GitHub access control. Called before each `gh`
         * command with the parsed argv, the caller, the declared repository,
         * and the caller's token. Return `true` to run it.
         */
        readonly authorize: GitHubAuthorize<GitHubUserAuthorizeRequest>;
        /**
         * `"user"` uses the caller's own GitHub token, as in `connect({
         * connector, principalType: "user" })`: eve signs them in when needed
         * and again when GitHub rejects the token.
         */
        readonly principalType: "user";
      }
    | undefined;
}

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
 * Callback that installs GitHub credential header rules into the sandbox's network policy for one command or a coalesced batch of concurrent same-session `gh` commands, then receives `null` to remove them.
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

const gitConfigSchema: StandardConfigSchema<GitExtensionConfig> = z.object({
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
});

/**
 * Adds GitHub support to an agent: GitHub instructions and a `pr` skill.
 * With `github` config, it also adds the Connect-brokered `gh` tool and signed commits; without it, the agent uses the `gh` and `git` CLIs from its own shell.
 */
export default defineExtension({
  config: gitConfigSchema,
});
