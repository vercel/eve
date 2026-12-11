import { Command, CommanderError } from "#compiled/commander/index.js";
import type { CliApplicationContext } from "#cli/application-command.js";
import { resolveCliApplicationProject } from "#cli/application-root.js";
import type { EveCliTelemetry } from "#cli/telemetry/index.js";
import { resolveInstalledPackageInfo } from "#internal/application/package.js";
import { resolveApplicationRoot } from "#internal/application/paths.js";
import { resolveEveProjectContext } from "#internal/project-context.js";

export interface CliOutputLogger {
  error(message: string): void;
  log(message: string): void;
}

export function resolveCliPackageVersion(): string {
  return resolveInstalledPackageInfo().version;
}

export function createCliApplicationContext(
  resolveProject: typeof resolveCliApplicationProject = resolveCliApplicationProject,
): CliApplicationContext {
  const applicationContext: CliApplicationContext = {
    root: resolveApplicationRoot(),
    async resolve() {
      const project = await resolveProject(applicationContext.root);
      applicationContext.project = project;
      applicationContext.root = project.appRoot;
    },
    async resolveAgent() {
      return resolveEveProjectContext(applicationContext.root);
    },
  };
  return applicationContext;
}

export function createBaseCliProgram(
  logger: CliOutputLogger,
  version: string = resolveCliPackageVersion(),
): Command {
  return new Command()
    .name("eve")
    .version(version)
    .showHelpAfterError()
    .exitOverride()
    .configureOutput({
      writeErr: (message) => {
        logger.error(message.trimEnd());
      },
      writeOut: (message) => {
        logger.log(message.trimEnd());
      },
    });
}

export async function runParsedCliCommand(
  program: Command,
  argv: string[],
  telemetry: Pick<EveCliTelemetry, "flush" | "trackOutcome">,
  options?: { onUsageError?: (error: CommanderError) => Promise<void> },
): Promise<void> {
  try {
    await program.parseAsync(argv, { from: "user" });
    const failed = typeof process.exitCode === "number" && process.exitCode !== 0;
    telemetry.trackOutcome(failed ? "error" : "success");
  } catch (error) {
    if (error instanceof CommanderError && error.exitCode === 0) {
      telemetry.trackOutcome("success");
      return;
    }
    telemetry.trackOutcome(error instanceof CommanderError ? "usage_error" : "error");
    if (error instanceof CommanderError) {
      await options?.onUsageError?.(error);
      throw new Error(error.message);
    }
    throw error;
  } finally {
    await telemetry.flush();
  }
}
