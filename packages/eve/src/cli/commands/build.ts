import { resolve } from "node:path";

import { Option, type Command } from "commander";
import type { CliApplicationContext } from "#cli/application-command.js";
import { resolveInternalVercelServiceOutput } from "#cli/vercel-service-output.js";
import { createCliTheme, renderCliTaggedLine } from "#cli/ui/output.js";
import { EVE_INTERNAL_AGENT_WORKSPACE_MEMBER_ENV } from "#internal/application/build-output-environment.js";
import type { ApplicationBuildOptions } from "#internal/build/host/types.js";
import { resolveEveHostMode, type EveHostMode } from "#shared/host-mode.js";
import {
  EVE_PUBLIC_ROUTE_PREFIX_ENV,
  normalizePublicRoutePrefix,
} from "#shared/public-route-prefix.js";

export type BuildHost = (appRoot: string, options: ApplicationBuildOptions) => Promise<string>;

interface BuildCommandLogger {
  log(message: string): void;
}

interface BuildCliOptions {
  host?: string;
  profile?: string;
  skipSandboxPrewarm?: boolean;
}

export function registerBuildCommand(input: {
  readonly applicationContext: CliApplicationContext;
  readonly buildHost?: BuildHost;
  readonly logger: BuildCommandLogger;
  readonly program: Command;
}): void {
  const theme = createCliTheme();

  input.program
    .command("build")
    .hook("preAction", async () => {
      const context = await input.applicationContext.resolveAgent();
      if (context.kind !== "workspace") await input.applicationContext.resolve();
    })
    .description("Build the current eve application.")
    .option("--profile <path>", "Write best-effort timing and output-size profile JSON to a file")
    .option("--skip-sandbox-prewarm", "Skip sandbox preparation; output may not be deployable")
    .addOption(
      new Option("--host <host>", "Production session host runtime")
        .choices(["workflow", "world"])
        .hideHelp(),
    )
    .action(async (options: BuildCliOptions) => {
      const { loadDevelopmentEnvironmentFiles } = await import("#cli/dev/environment.js");

      await loadDevelopmentEnvironmentFiles(input.applicationContext.root);

      const projectContext = await input.applicationContext.resolveAgent();
      if (projectContext.kind === "workspace") {
        if (options.profile !== undefined) {
          throw new Error(
            "Workspace builds do not support --profile. Run it from an individual agent directory.",
          );
        }
        const { buildAgentWorkspace } = await import("#internal/vercel/build-agent-workspace.js");
        const outputDir = await buildAgentWorkspace(projectContext.workspace, {
          skipSandboxPrewarm: options.skipSandboxPrewarm,
        });
        input.logger.log(
          renderCliTaggedLine(theme, {
            message: `built output at ${outputDir}`,
            tag: "build",
            tone: "success",
          }),
        );
        return;
      }

      const buildHost =
        input.buildHost ?? (await import("#internal/build/host.js")).buildApplication;
      const profileOutputPath =
        options.profile === undefined
          ? undefined
          : resolve(input.applicationContext.root, options.profile);
      const host = resolveEveHostMode(options.host);
      const buildOptions: {
        host?: EveHostMode;
        profileOutputPath?: string;
        readonly publicRoutePrefix: ApplicationBuildOptions["publicRoutePrefix"];
        readonly skipSandboxPrewarm: boolean;
        readonly vercelServiceOutput: ApplicationBuildOptions["vercelServiceOutput"];
        readonly workspaceMember: boolean;
      } = {
        publicRoutePrefix: normalizePublicRoutePrefix(process.env[EVE_PUBLIC_ROUTE_PREFIX_ENV]),
        skipSandboxPrewarm: options.skipSandboxPrewarm === true,
        vercelServiceOutput: resolveInternalVercelServiceOutput(input.applicationContext.root),
        workspaceMember:
          projectContext.kind === "workspace-member" ||
          process.env[EVE_INTERNAL_AGENT_WORKSPACE_MEMBER_ENV] === "1",
      };
      if (options.host !== undefined || host !== "workflow") {
        buildOptions.host = host;
      }
      if (profileOutputPath !== undefined) {
        buildOptions.profileOutputPath = profileOutputPath;
      }
      const outputDir = await buildHost(input.applicationContext.root, buildOptions);
      input.logger.log(
        renderCliTaggedLine(theme, {
          message: `built output at ${outputDir}`,
          tag: "build",
          tone: "success",
        }),
      );
    });
}
