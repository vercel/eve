import { resolve } from "node:path";

import { Command, CommanderError } from "#compiled/commander/index.js";
import type { CliApplicationContext } from "#cli/application-command.js";
import { resolveCliApplicationProject } from "#cli/application-root.js";
import { registerDevelopmentCommand } from "#cli/dev/command.js";
import { createDeferredTelemetry } from "#cli/telemetry/deferred.js";
import { resolveInstalledPackageInfo } from "#internal/application/package.js";

export async function runCli(argv: string[] = process.argv.slice(2)): Promise<void> {
  const version = resolveInstalledPackageInfo().version;
  const applicationContext: CliApplicationContext = {
    root: resolve(process.cwd()),
    async resolve() {
      const project = await resolveCliApplicationProject(applicationContext.root);
      applicationContext.project = project;
      applicationContext.root = project.appRoot;
    },
    async resolveAgent() {
      const { resolveEveProjectContext } = await import("#internal/project-context.js");
      return resolveEveProjectContext(applicationContext.root);
    },
  };
  const telemetry = createDeferredTelemetry(version);
  const program = new Command();
  program.name("eve").version(version).showHelpAfterError().exitOverride();
  registerDevelopmentCommand({
    applicationContext,
    logger: console,
    program,
    runtime: {},
    telemetry,
  });
  telemetry.trackCommand("dev");
  await telemetry.notify(console);

  try {
    await program.parseAsync(argv, { from: "user" });
    telemetry.trackOutcome("success");
  } catch (error) {
    if (error instanceof CommanderError && error.exitCode === 0) {
      telemetry.trackOutcome("success");
      return;
    }
    telemetry.trackOutcome(error instanceof CommanderError ? "usage_error" : "error");
    if (error instanceof CommanderError) {
      throw new Error(error.message);
    }
    throw error;
  } finally {
    await telemetry.flush();
  }
}
