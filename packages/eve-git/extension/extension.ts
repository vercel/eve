import { defineExtension } from "eve/extension";
import type { ToolAuthProvider } from "eve/tools";
import { z } from "zod";

import { resolveGitHubEndpoints } from "./lib/github-hosts.ts";
import type {
  GitHubAppAuthorizeRequest,
  GitHubAppTokenResolver,
  GitHubAttribution,
  GitHubAuthorize,
  GitHubConfig,
  GitHubDeliveryMode,
  GitHubUserAuthorizeRequest,
} from "./lib/github-shell.ts";
export { gitHubAppTokenProvider } from "./lib/github-app-auth.ts";
export type {
  GitHubAppAuthorizeRequest,
  GitHubAppTokenProviderOptions,
  GitHubAppTokenRequest,
  GitHubAppTokenResolver,
  GitHubAttribution,
  GitHubAuthorize,
  GitHubAuthorizeRequest,
  GitHubCoAuthor,
  GitHubDeliveryMode,
  GitHubLeaseRule,
  GitHubUserAuthorizeRequest,
} from "./lib/github-shell.ts";

/**
 * Callback that installs GitHub credential header rules into the sandbox's network policy for one command or a coalesced batch of concurrent same-session `gh` commands, then receives `null` to remove them.
 * It must preserve the consumer's other network rules.
 */
export type GitHubLeaseBroker = NonNullable<GitHubConfig["broker"]>;

const fn = <T>() => z.custom<T>((value) => typeof value === "function");

const githubBase = {
  /** Optional REST API base URL override, for example behind a reverse proxy. */
  apiBaseUrl: z.string().min(1).optional(),
  /**
   * Resolves the person each turn publishes for. Their `Co-authored-by`
   * trailer ends signed commits, pull requests, and (when `commentFooter` is
   * omitted) comments and reviews; when `commentFooter` is set, it ends
   * comments, reviews, and review replies instead.
   */
  attribution: fn<GitHubAttribution>().optional(),
  /**
   * Installs and removes sandbox firewall credential rules. Required when
   * `delivery` is `"firewall"` (default); omit when `delivery` is `"command"`.
   */
  broker: fn<GitHubLeaseBroker>().optional(),
  /**
   * How credentials reach each command: `"firewall"` (default) injects them at
   * the sandbox firewall via `broker`; `"command"` passes them only in each
   * invocation's environment for Docker, Host, or custom sandboxes.
   */
  delivery: z.enum(["firewall", "command"]).optional(),
  /**
   * GitHub hostname, such as `"github.com"` (default), `"acme.ghe.com"`, or
   * `"github.acme.internal"` for GitHub Enterprise Server.
   */
  host: z.string().min(1).optional(),
};

const userAuthorization = z.custom<ToolAuthProvider>(
  (value) =>
    typeof value === "object" &&
    value !== null &&
    typeof (value as { getToken?: unknown }).getToken === "function" &&
    (value as { principalType?: unknown }).principalType === "user",
  {
    message:
      'github.authorization must be an object with a `getToken` function and `principalType: "user"`; an app-scoped provider would share one token across callers',
  },
);

/**
 * Adds GitHub support to an agent: GitHub instructions and a `pr` skill.
 * With `github` config, it also adds the authenticated `gh` tool and signed commits; without it, the agent uses the `gh` and `git` CLIs from its own shell.
 */
export default defineExtension({
  config: z.object({
    /**
     * Authenticated GitHub access. When set, the extension contributes the
     * `gh` tool and the signed-commit pull request workflow. Without it,
     * agents use the `gh` and `git` CLIs from their own shell. `principalType`
     * selects whose token runs commands and what `authorize` receives.
     */
    github: z
      .discriminatedUnion("principalType", [
        z.object({
          ...githubBase,
          /**
           * The agent's only GitHub access control. Called before each `gh`
           * command with the parsed argv, the caller, the declared owner and
           * repository, and the installation token. Return `true` to run it.
           */
          authorize: fn<GitHubAuthorize<GitHubAppAuthorizeRequest>>(),
          /** Vercel Connect connector that mints GitHub App installation tokens. Set exactly one of `connector` or `getToken`. */
          connector: z.string().min(1).optional(),
          /** Custom app token resolver (such as {@link gitHubAppTokenProvider}) used without Vercel Connect. Set exactly one of `connector` or `getToken`. */
          getToken: fn<GitHubAppTokenResolver>().optional(),
          /**
           * Installation permissions each minted token carries, such as `"contents:write"`.
           * Omit it for every permission the App holds.
           */
          permissions: z.array(z.string().min(1)).min(1).optional(),
          /** `"app"` mints GitHub App installation tokens. */
          principalType: z.literal("app"),
        }),
        z.object({
          ...githubBase,
          /**
           * Your own source of each caller's GitHub token, in the shape a
           * connection's `auth` takes (`getToken`, `principalType: "user"`,
           * plus optional `startAuthorization` and `completeAuthorization`).
           * Set exactly one of `connector` or `authorization`.
           */
          authorization: userAuthorization.optional(),
          /**
           * The agent's only GitHub access control. Called before each `gh`
           * command with the parsed argv, the caller, the declared repository,
           * and the caller's token. Return `true` to run it.
           */
          authorize: fn<GitHubAuthorize<GitHubUserAuthorizeRequest>>(),
          /** Vercel Connect connector holding each caller's GitHub token. Set exactly one of `connector` or `authorization`. */
          connector: z.string().min(1).optional(),
          /**
           * `"user"` uses the caller's own GitHub token, signing them in when
           * needed and again when GitHub rejects the token.
           */
          principalType: z.literal("user"),
        }),
      ])
      .superRefine((value, ctx) => {
        const delivery: GitHubDeliveryMode = value.delivery ?? "firewall";
        if (delivery === "firewall" && value.broker === undefined) {
          ctx.addIssue({
            code: "custom",
            message: 'github.broker is required unless delivery is "command"',
            path: ["broker"],
          });
        } else if (delivery === "command" && value.broker !== undefined) {
          ctx.addIssue({
            code: "custom",
            message: 'github.broker cannot be set when delivery is "command"',
            path: ["broker"],
          });
        }
        if (value.principalType === "app") {
          if ((value.connector === undefined) === (value.getToken === undefined)) {
            ctx.addIssue({
              code: "custom",
              message: "github: set exactly one of `connector` and `getToken`",
              path: ["connector"],
            });
          }
        } else if ((value.connector === undefined) === (value.authorization === undefined)) {
          ctx.addIssue({
            code: "custom",
            message: "github: set exactly one of `connector` and `authorization`",
            path: ["connector"],
          });
        }
        if (value.host !== undefined || value.apiBaseUrl !== undefined) {
          try {
            resolveGitHubEndpoints({ apiBaseUrl: value.apiBaseUrl, host: value.host });
          } catch (error) {
            ctx.addIssue({
              code: "custom",
              message: error instanceof Error ? error.message : String(error),
              path: [value.host !== undefined ? "host" : "apiBaseUrl"],
            });
          }
        }
      })
      .optional(),
  }),
});
