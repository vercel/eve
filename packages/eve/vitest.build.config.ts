import { availableParallelism } from "node:os";
import { defineConfig } from "vitest/config";

import {
  FRAMEWORK_SCENARIO_FILES,
  PACKAGING_SCENARIO_FILES,
  PRODUCTION_BUILD_SCENARIO_FILES,
  SCENARIO_ALIASES,
  SCENARIO_TARBALL_GLOBAL_SETUP,
  SCENARIO_TEST_OPTIONS,
} from "./vitest.scenario-shared.ts";
import { createWeightFirstSequencer, lptShardLists, parseShard } from "./vitest.shard.ts";

const DEFAULT_BUILD_WEIGHT_MS = 5_000;

const MEASURED_BUILD_WEIGHTS_MS: Readonly<Record<string, number>> = {
  "src/ai/package.scenario.test.ts": 32_000,
  "src/internal/external-resources.scenario.test.ts": 5_000,
  "src/internal/nitro/host/authored-workflow-scope.scenario.test.ts": 37_000,
  "src/internal/nitro/host/build-deployment-id.scenario.test.ts": 10_000,
  "src/internal/nitro/host/build-extension.scenario.test.ts": 6_000,
  "src/internal/nitro/host/generated-host-data.scenario.test.ts": 3_000,
  "src/internal/nitro/host/host-config-isolation.scenario.test.ts": 4_000,
  "src/internal/nitro/host/host-routes.scenario.test.ts": 2_000,
  "src/internal/nitro/host/instrumentation-entry.scenario.test.ts": 6_000,
  "src/internal/nitro/host/react-server-module-map.scenario.test.ts": 30_000,
  "src/internal/nitro/host/relocated-production.scenario.test.ts": 18_000,
  "src/internal/nitro/host/start-production-server.scenario.test.ts": 1_000,
  "src/internal/nitro/host/vercel-schedules-output.scenario.test.ts": 5_000,
  "src/internal/nitro/host/vercel-service-output.scenario.test.ts": 9_000,
  "src/internal/workflow-build/builder.scenario.test.ts": 6_000,
  "src/self-modification/package-consumption.scenario.test.ts": 8_000,
  "test/scenarios/app-external-dependencies.scenario.test.ts": 29_000,
  "test/scenarios/app-runtime-dependencies.scenario.test.ts": 41_000,
  "test/scenarios/bin-build-output.scenario.test.ts": 22_000,
  "test/scenarios/bundle-module-evaluation.scenario.test.ts": 4_000,
  "test/scenarios/cli.scenario.test.ts": 27_000,
  "test/scenarios/compile-agent.scenario.test.ts": 4_000,
  "test/scenarios/eve-init.scenario.test.ts": 7_000,
  "test/scenarios/file-memory-provider.scenario.test.ts": 1_000,
  "test/scenarios/framework-next-build.scenario.test.ts": 46_000,
  "test/scenarios/framework-nuxt-build.scenario.test.ts": 15_000,
  "test/scenarios/framework-nuxt-dev.scenario.test.ts": 9_000,
  "test/scenarios/framework-solid-build.scenario.test.ts": 4_000,
  "test/scenarios/framework-sveltekit-build.scenario.test.ts": 13_000,
  "test/scenarios/framework-tanstack-build.scenario.test.ts": 7_000,
  "test/scenarios/framework-vite-build.scenario.test.ts": 6_000,
  "test/scenarios/framework-vite-dev.scenario.test.ts": 2_000,
  "test/scenarios/hostless-agent-workspace.scenario.test.ts": 14_000,
  "test/scenarios/mounted-extension-installed.scenario.test.ts": 2_000,
  "test/scenarios/next-entrypoint-isolation.scenario.test.ts": 1_000,
  "test/scenarios/nitro-bundle-report.scenario.test.ts": 8_000,
  "test/scenarios/packed-host-build.scenario.test.ts": 37_000,
  "test/scenarios/production-build-isolation.scenario.test.ts": 33_000,
  "test/scenarios/registry-channel-web-tanstack.scenario.test.ts": 17_000,
  "test/scenarios/web-chat-service-build.scenario.test.ts": 9_000,
};

function buildFileWeight(file: string): number {
  const normalized = file.replaceAll("\\", "/");
  const measured = MEASURED_BUILD_WEIGHTS_MS[normalized];
  if (measured !== undefined) return measured;
  for (const [path, weight] of Object.entries(MEASURED_BUILD_WEIGHTS_MS)) {
    if (normalized.endsWith(`/${path}`)) return weight;
  }
  return DEFAULT_BUILD_WEIGHT_MS;
}

const BUILD_SHARD = parseShard(process.env.EVE_BUILD_SHARD, "EVE_BUILD_SHARD");
const [SHARD_FRAMEWORK_BUILDS, SHARD_PRODUCTION_BUILD, SHARD_PACKAGING] = lptShardLists(
  [FRAMEWORK_SCENARIO_FILES, PRODUCTION_BUILD_SCENARIO_FILES, PACKAGING_SCENARIO_FILES],
  BUILD_SHARD,
  buildFileWeight,
  "EVE_BUILD_SHARD",
) as [string[], string[], string[]];

const WeightFirstSequencer = createWeightFirstSequencer(buildFileWeight);

export default defineConfig({
  resolve: {
    alias: SCENARIO_ALIASES,
  },
  test: {
    globalSetup: ["./test/setup/sandbox-image.ts"],
    maxWorkers: Math.min(2, Math.max(1, Math.floor(availableParallelism() / 2))),
    projects: [
      {
        extends: true,
        test: {
          environment: "node",
          include: ["test/framework-fixtures/**/*.test.ts"],
          name: "framework-fixtures",
          setupFiles: ["./test/setup/clear-vercel-env.ts"],
          testTimeout: 300_000,
        },
      },
      {
        extends: true,
        test: {
          ...SCENARIO_TEST_OPTIONS,
          globalSetup: SCENARIO_TARBALL_GLOBAL_SETUP,
          hookTimeout: 180_000,
          include: SHARD_FRAMEWORK_BUILDS,
          name: "framework-builds",
          testTimeout: 180_000,
        },
      },
      {
        extends: true,
        test: {
          ...SCENARIO_TEST_OPTIONS,
          globalSetup: SCENARIO_TARBALL_GLOBAL_SETUP,
          hookTimeout: 180_000,
          include: SHARD_PRODUCTION_BUILD,
          name: "production-build",
          testTimeout: 180_000,
        },
      },
      {
        extends: true,
        test: {
          ...SCENARIO_TEST_OPTIONS,
          globalSetup: SCENARIO_TARBALL_GLOBAL_SETUP,
          hookTimeout: 180_000,
          include: SHARD_PACKAGING,
          name: "packaging",
          testTimeout: 180_000,
        },
      },
    ],
    sequence: {
      sequencer: WeightFirstSequencer,
    },
  },
});
