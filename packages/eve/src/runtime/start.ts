import { processApp, type App, type ProcessApp } from "#runtime/app.js";
import { PROCESS_PHASES, type BootPhase } from "#runtime/lifecycle.js";

const INSTRUMENTATION_PHASE = {
  name: "instrumentation",
  async run(app) {
    await app.instrumentation.setup;
  },
} as const satisfies BootPhase<undefined>;

export const BOOT_PHASES = [...PROCESS_PHASES, INSTRUMENTATION_PHASE] as const;

export async function start(): Promise<App> {
  const app = processApp();
  if (app.bootedPhases < PROCESS_PHASES.length) {
    throw new Error(
      "eve tried to start the app before installing its platform, queue namespace, and compiled artifacts. Run bootProcess() through the artifacts phase first.",
    );
  }
  await INSTRUMENTATION_PHASE.run(app);
  app.started = toStartedApp(app);
  return app.started;
}

function toStartedApp({ platform, hosts, lifetime }: ProcessApp): App {
  if (platform === undefined) {
    throw new Error(
      "eve finished its boot phases without a platform. Each boot phase list must install a platform.",
    );
  }
  return { hosts, lifetime, platform };
}
