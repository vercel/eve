import { describe, expect, it } from "vitest";

import { WEATHER_AGENT_DESCRIPTOR } from "#testing/scenario-apps/weather-agent.js";
import { useScenarioApp } from "#testing/scenario-app.js";
import {
  DEV_SERVER_SHUTDOWN_DEADLINE_MS,
  signalEveDevDuringStartup,
  startEveDev,
} from "#testing/dev-server-harness.js";

const scenarioApp = useScenarioApp();

describe("eve dev shutdown", () => {
  it("exits cleanly after SIGINT", async () => {
    const app = await scenarioApp(WEATHER_AGENT_DESCRIPTOR);
    const server = await startEveDev(app.appRoot);

    const exit = await server.signalAndAwaitExit("SIGINT", DEV_SERVER_SHUTDOWN_DEADLINE_MS);

    expect(exit.forcedKill).toBe(false);
    expect(exit.code).toBe(0);
    expect(exit.signal).toBe(null);
    await expect(fetch(server.url)).rejects.toThrow();
  }, 120_000);

  it("exits cleanly when signalled during startup", async () => {
    const app = await scenarioApp(WEATHER_AGENT_DESCRIPTOR);
    const exit = await signalEveDevDuringStartup(app.appRoot, "SIGTERM");

    expect(exit.forcedKill).toBe(false);
  }, 120_000);
});
