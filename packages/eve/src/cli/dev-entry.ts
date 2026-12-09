import { Command, CommanderError } from "#compiled/commander/index.js";
import type { CliApplicationContext } from "#cli/application-command.js";
import { resolveCliApplicationProject } from "#cli/application-root.js";
import { registerDevelopmentCommand } from "#cli/dev/command.js";
import type { EveCliTelemetry } from "#cli/telemetry/index.js";
import { resolveInstalledPackageInfo } from "#internal/application/package.js";
import { resolveApplicationRoot } from "#internal/application/paths.js";
import { resolveEveProjectContext } from "#internal/project-context.js";

const NOOP_TELEMETRY: EveCliTelemetry = {
  flush: async () => {},
  notify: async () => {},
  trackCommand: () => {},
  trackDevContext: () => {},
  trackOutcome: () => {},
  trackSetupStep: () => {},
  trackSetupTerminal: () => {},
};

function createDeferredTelemetry(version: string): EveCliTelemetry {
  if (process.env.NODE_ENV === "test" || Boolean(process.env.EVE_TELEMETRY_DISABLED)) {
    return NOOP_TELEMETRY;
  }
  const queued: Array<(target: EveCliTelemetry) => void> = [];
  let resolved: EveCliTelemetry | undefined;
  let loaded: Promise<EveCliTelemetry> | undefined;
  const load = (): Promise<EveCliTelemetry> => {
    loaded ??= import("#cli/telemetry/index.js").then(({ createEveCliTelemetry }) => {
      const real = createEveCliTelemetry(version);
      resolved = real;
      for (const fn of queued.splice(0)) fn(real);
      return real;
    });
    return loaded;
  };
  const record = (fn: (target: EveCliTelemetry) => void): void => {
    if (resolved !== undefined) fn(resolved);
    else queued.push(fn);
  };
  return {
    flush: async () => {
      if (loaded === undefined && queued.length === 0) return;
      await (await load()).flush();
    },
    notify: async (logger) => {
      if (!process.stderr.isTTY) return;
      await (await load()).notify(logger);
    },
    trackCommand: (command) => record((t) => t.trackCommand(command)),
    trackDevContext: (input) => record((t) => t.trackDevContext(input)),
    trackOutcome: (outcome) => record((t) => t.trackOutcome(outcome)),
    trackSetupStep: (event) => record((t) => t.trackSetupStep(event)),
    trackSetupTerminal: (event) => record((t) => t.trackSetupTerminal(event)),
  };
}

export async function runCli(argv: string[] = process.argv.slice(2)): Promise<void> {
  const version = resolveInstalledPackageInfo().version;
  const applicationContext: CliApplicationContext = {
    root: resolveApplicationRoot(),
    async resolve() {
      const project = await resolveCliApplicationProject(applicationContext.root);
      applicationContext.project = project;
      applicationContext.root = project.appRoot;
    },
    async resolveAgent() {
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
