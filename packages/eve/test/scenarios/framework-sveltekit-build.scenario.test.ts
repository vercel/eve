import { readFile } from "node:fs/promises";
import { join } from "node:path";

import { VERCEL_BUILD_TEST_ENV } from "#testing/vercel-env.js";
import { describe, expect, it } from "vitest";

import { createSvelteKitEveServiceDescriptor } from "#testing/scenario-apps/sveltekit-eve-service.js";
import { useScenarioApp } from "#testing/scenario-app.js";
import { runPnpmCommand } from "#testing/process-cli/run-pnpm-command.js";

const scenarioApp = useScenarioApp();

async function readVercelOutputConfig(outputRoot: string): Promise<{
  readonly routes: readonly unknown[];
  readonly services: Record<string, unknown>;
}> {
  const config: unknown = JSON.parse(await readFile(join(outputRoot, "config.json"), "utf8"));

  if (
    typeof config !== "object" ||
    config === null ||
    !("routes" in config) ||
    !Array.isArray(config.routes)
  ) {
    throw new Error("Expected Vercel Build Output config.json to contain a routes array.");
  }

  const services =
    "services" in config && typeof config.services === "object" && config.services !== null
      ? (config.services as Record<string, unknown>)
      : {};

  return { routes: config.routes, services };
}

describe("framework-sveltekit build", () => {
  it.each([2, 3] as const)(
    "emits the eve service and route into the SvelteKit %i Vercel Build Output",
    async (sveltekitMajor) => {
      const app = await scenarioApp(
        createSvelteKitEveServiceDescriptor({ installDependencies: true, sveltekitMajor }),
      );

      await runPnpmCommand({
        args: ["exec", "vite", "build"],
        cwd: app.appRoot,
        env: {
          ...process.env,
          ...VERCEL_BUILD_TEST_ENV,
          VERCEL_ENV: "production",
        },
      });

      const { routes, services } = await readVercelOutputConfig(
        join(app.appRoot, ".vercel", "output"),
      );
      const eveRouteIndex = routes.findIndex(
        (route) =>
          typeof route === "object" &&
          route !== null &&
          "src" in route &&
          route.src === "^/eve/v1/(.*)$" &&
          "destination" in route,
      );
      const filesystemIndex = routes.findIndex(
        (route) =>
          typeof route === "object" &&
          route !== null &&
          "handle" in route &&
          route.handle === "filesystem",
      );

      expect(routes[eveRouteIndex]).toEqual(
        expect.objectContaining({
          destination: { service: "eve", type: "service" },
          src: "^/eve/v1/(.*)$",
        }),
      );
      if (filesystemIndex !== -1) {
        expect(eveRouteIndex).toBeLessThan(filesystemIndex);
      }
      expect(services.eve).toEqual(
        expect.objectContaining({
          framework: "eve",
          root: ".eve/vercel-services/eve",
        }),
      );
    },
    300_000,
  );
});
