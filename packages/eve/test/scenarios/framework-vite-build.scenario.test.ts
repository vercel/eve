import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { createViteEveServiceDescriptor } from "#testing/scenario-apps/vite-eve-service.js";
import { useScenarioApp } from "#testing/scenario-app.js";
import { runPnpmCommand } from "#testing/process-cli/run-pnpm-command.js";
import { EVE_VERCEL_ROUTE_PATH_BLOCK_ROUTE } from "#shared/eve-route-path.js";

const scenarioApp = useScenarioApp();

interface VercelOutputConfig {
  readonly routes: readonly {
    readonly dest?: string;
    readonly handle?: string;
    readonly src?: string;
  }[];
  readonly services: Record<string, unknown>;
  readonly version?: number;
}

async function buildForVercel(appRoot: string): Promise<VercelOutputConfig> {
  await runPnpmCommand({
    args: ["exec", "vite", "build"],
    cwd: appRoot,
    env: { ...process.env, VERCEL: "1" },
  });
  const configPath = join(appRoot, ".vercel", "output", "config.json");
  return JSON.parse(await readFile(configPath, "utf8")) as VercelOutputConfig;
}

describe("framework-vite build", () => {
  it("adds the eve service and route to the app's Vercel Build Output", async () => {
    const app = await scenarioApp(createViteEveServiceDescriptor());

    const config = await buildForVercel(app.appRoot);

    const eveRouteIndex = config.routes.findIndex((route) => route.src === "^/eve/v1/(.*)$");
    const filesystemIndex = config.routes.findIndex((route) => route.handle === "filesystem");

    expect(config.routes[eveRouteIndex]).toEqual({
      destination: { service: "eve", type: "service" },
      src: "^/eve/v1/(.*)$",
    });
    expect(filesystemIndex).not.toBe(-1);
    expect(eveRouteIndex).toBeLessThan(filesystemIndex);
    expect(config.services.eve).toEqual(
      expect.objectContaining({ framework: "eve", root: ".eve/vercel-services/eve" }),
    );
  }, 300_000);

  it("writes a static Build Output with an SPA fallback when no adapter writes one", async () => {
    const app = await scenarioApp(createViteEveServiceDescriptor({ buildOutputAdapter: false }));

    const config = await buildForVercel(app.appRoot);

    const staticRoot = join(app.appRoot, ".vercel", "output", "static");
    expect(await readFile(join(staticRoot, "index.html"), "utf8")).toContain(
      "<title>eve Vite deployment</title>",
    );
    expect(await readdir(join(staticRoot, "assets"))).toContainEqual(
      expect.stringMatching(/\.js$/),
    );
    expect(config.version).toBe(3);
    expect(config.routes).toEqual([
      EVE_VERCEL_ROUTE_PATH_BLOCK_ROUTE,
      { destination: { service: "eve", type: "service" }, src: "^/eve/v1/(.*)$" },
      { handle: "filesystem" },
      { dest: "/index.html", src: "^\\/(.*)$" },
    ]);
    expect(config.services.eve).toEqual(
      expect.objectContaining({ framework: "eve", root: ".eve/vercel-services/eve" }),
    );
  }, 300_000);
});
