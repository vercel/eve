import { Command, CommanderError } from "#compiled/commander/index.js";
import type { CliApplicationContext } from "#cli/application-command.js";
import { resolveCliApplicationProject } from "#cli/application-root.js";
import { registerDevelopmentCommand } from "#cli/dev/command.js";
import type { EveCliTelemetry } from "#cli/telemetry/index.js";
import { resolveInstalledPackageInfo } from "#internal/application/package.js";
import { resolveApplicationRoot } from "#internal/application/paths.js";
import { resolveEveProjectContext } from "#internal/project-context.js";

function isTelemetryDisabled(): boolean {
  const disabled = process.env.EVE_TELEMETRY_DISABLED?.trim().toLowerCase();
  const doNotTrack = process.env.DO_NOT_TRACK?.trim().toLowerCase();
  return (
    disabled === "1" ||
    disabled === "true" ||
    disabled === "yes" ||
    doNotTrack === "1" ||
    doNotTrack === "true"
  );
}

function createDeferredTelemetry(version: string): EveCliTelemetry {
  if (isTelemetryDisabled()) {
    return {
      flush: async () => {},
      notify: async () => {},
      trackCommand: () => {},
      trackDevContext: () => {},
      trackOutcome: () => {},
      trackSetupStep: () => {},
      trackSetupTerminal: () => {},
    };
  }
  const queued: Array<(target: EveCliTelemetry) => void> = [];
  let loaded: Promise<EveCliTelemetry> | undefined;
  const ensure = () => {
    loaded ??= import("#cli/telemetry/index.js").then(({ createEveCliTelemetry }) => {
      const real = createEveCliTelemetry(version);
      for (const fn of queued.splice(0)) fn(real);
      return real;
    });
    return loaded;
  };
  const enqueue = (fn: (target: EveCliTelemetry) => void) => {
    if (loaded === undefined) {
      queued.push(fn);
      void ensure();
    } else {
      void loaded.then(fn);
    }
  };
  return {
    flush: async () => await (await ensure()).flush(),
    notify: async (logger) => await (await ensure()).notify(logger),
    trackCommand: (command) => enqueue((t) => t.trackCommand(command)),
    trackDevContext: (input) => enqueue((t) => t.trackDevContext(input)),
    trackOutcome: (outcome) => enqueue((t) => t.trackOutcome(outcome)),
    trackSetupStep: (event) => enqueue((t) => t.trackSetupStep(event)),
    trackSetupTerminal: (event) => enqueue((t) => t.trackSetupTerminal(event)),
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
