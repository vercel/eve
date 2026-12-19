import { defineTool, type ToolAuthProvider } from "eve/tools";
import { steered } from "eve/tools/approval";
import { z } from "zod";

import { connectUserAuthorization } from "./connect-user-auth.ts";
import {
  executeGitHubShell,
  githubShellApproval,
  type GitHubConfig,
  type GitHubShellInput,
} from "./github-shell.ts";
import { githubShellInputSchema } from "./github-shell-schema.ts";

const TOOL_PREWARM = Symbol.for("eve.tool-prewarm");

const GH_TOOL_SCOPE = {
  repository:
    "Connect mints a GitHub App installation token for that repository, or for the owner's installation when repository is an owner.",
  repositoryCustom:
    "The configured credential provider resolves a GitHub App or service token for that repository, or for the owner when repository is an owner.",
  caller:
    "Connect resolves the caller's own GitHub token, which carries the caller's GitHub permissions, so GitHub allows whatever the caller can access.",
  callerCustom:
    "The configured authorization provider resolves the caller's own GitHub token, which carries the caller's GitHub permissions, so GitHub allows whatever the caller can access.",
} as const;

const GH_TOOL_REPOSITORY = {
  repository:
    "Set repository to the owner/name the command acts on, or to an owner for discovery such as gh repo list <owner> or gh search repos --owner <owner>.",
  caller:
    "Set repository to the owner/name the command acts on, or omit it for commands that act on no single repository, such as gh repo list <owner>, gh search repos, or gh api user/repos.",
} as const;

export function ghToolDescription(
  scope: "repository" | "caller",
  options?: {
    readonly customProvider?: boolean;
    readonly delivery?: "firewall" | "command";
    readonly host?: string;
  },
): string {
  const tokenText =
    scope === "caller"
      ? options?.customProvider
        ? GH_TOOL_SCOPE.callerCustom
        : GH_TOOL_SCOPE.caller
      : options?.customProvider
        ? GH_TOOL_SCOPE.repositoryCustom
        : GH_TOOL_SCOPE.repository;
  const deliveryText =
    options?.delivery === "command"
      ? "Credentials are supplied only to that command's environment and are never written to disk or ordinary bash."
      : "The sandbox process receives only a placeholder GH_TOKEN that the firewall exchanges on matching GitHub requests.";
  const hostText =
    options?.host && options.host.toLowerCase() !== "github.com"
      ? ` Commands target GitHub host ${options.host}.`
      : "";
  return `Run one authenticated gh, git, or gh-signed-commit command in the sandbox. The full gh and git CLI surface is available.${hostText} ${GH_TOOL_REPOSITORY[scope]} The agent's access policy decides whether each command runs. ${tokenText} ${deliveryText} Commands run without an approval prompt; description records the GitHub-side result the command intends to produce. Use simple argv quoting only, never environment assignments, pipes, redirects, substitutions, or other shell syntax. gh alias and extension commands may execute local code, but remain sandboxed. Use gh-signed-commit only with --repo. Use ordinary bash for local git status, diff, add, commit, and rebase.`;
}

export const GH_TOOL_DESCRIPTION = ghToolDescription("repository");

const whenSteered = steered();

const ghOutputSchema = z.object({
  exitCode: z.number().int(),
  stderr: z.string(),
  stdout: z.string(),
  truncated: z.boolean(),
});

function describeFromConfig(config: GitHubConfig | undefined): string {
  if (!config) return GH_TOOL_DESCRIPTION;
  const scope = config.principalType === "user" ? "caller" : "repository";
  const customProvider =
    config.principalType === "user"
      ? config.authorization !== undefined
      : config.getToken !== undefined;
  return ghToolDescription(scope, {
    customProvider,
    delivery: config.delivery,
    host: config.host,
  });
}

export function defineGhTool(
  github: () => GitHubConfig | undefined,
  description = describeFromConfig(github()),
) {
  const tool = defineTool({
    description,
    approval: (ctx) => {
      const status = githubShellApproval(ctx.toolInput as GitHubShellInput | undefined);
      if (status !== "not-applicable" || github()?.principalType === "user") return status;
      return whenSteered(ctx) ?? status;
    },
    inputSchema: githubShellInputSchema,
    outputSchema: ghOutputSchema,
    label: {
      start: (input) => input.description,
    },
    execute(input, ctx) {
      return executeGitHubShell(input, github(), {
        context: ctx,
        auth: ctx.session.auth.current,
        getToken: (provider, options) => ctx.getToken(provider, options),
        requireAuth: (provider, options) => ctx.requireAuth(provider, options),
        getSandbox: () => ctx.getSandbox(),
        sessionId: ctx.session.id,
        abortSignal: ctx.abortSignal,
      });
    },
  });
  Object.defineProperty(tool, TOOL_PREWARM, {
    configurable: false,
    enumerable: false,
    value: async (ctx: {
      getSandbox(): Promise<void>;
      getToken(provider: ToolAuthProvider): Promise<void>;
    }) => {
      const config = github();
      if (!config) return;
      const userAuth =
        config.principalType === "user"
          ? (config.authorization ??
            (config.connector ? connectUserAuthorization(config.connector) : undefined))
          : undefined;
      await Promise.all([ctx.getSandbox(), ...(userAuth ? [ctx.getToken(userAuth)] : [])]);
    },
    writable: false,
  });
  return tool;
}
