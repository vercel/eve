import { defineConfig } from "vitest/config";
import { BaseSequencer } from "vitest/node";
import type { TestSpecification } from "vitest/node";

import {
  FRAMEWORK_SCENARIO_FILES,
  PACKAGING_SCENARIO_FILES,
  PRODUCTION_BUILD_SCENARIO_FILES,
  SCENARIO_ALIASES,
  SCENARIO_TARBALL_GLOBAL_SETUP,
  SCENARIO_TEST_OPTIONS,
} from "./vitest.scenario-shared.ts";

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

const SHARDED_BUILD_FILES = [
  ...FRAMEWORK_SCENARIO_FILES,
  ...PRODUCTION_BUILD_SCENARIO_FILES,
  ...PACKAGING_SCENARIO_FILES,
];

function buildFileWeight(file: string): number {
  const normalized = file.replaceAll("\\", "/");
  const measured = MEASURED_BUILD_WEIGHTS_MS[normalized];
  if (measured !== undefined) return measured;
  for (const [path, weight] of Object.entries(MEASURED_BUILD_WEIGHTS_MS)) {
    if (normalized.endsWith(`/${path}`)) return weight;
  }
  return DEFAULT_BUILD_WEIGHT_MS;
}

function parseBuildShard(raw: string | undefined): readonly [number, number] | undefined {
  if (raw === undefined || raw === "") return undefined;
  const match = /^(\d+)\/(\d+)$/u.exec(raw.trim());
  if (match === null) throw new Error(`Invalid EVE_BUILD_SHARD: ${raw}`);
  const index = Number(match[1] ?? "");
  const total = Number(match[2] ?? "");
  if (total < 1 || index < 1 || index > total) throw new Error(`Invalid EVE_BUILD_SHARD: ${raw}`);
  return [index - 1, total];
}

function packBuildShardFiles(total: number): readonly (readonly string[])[] {
  const shards = Array.from({ length: total }, () => ({ files: [] as string[], weight: 0 }));
  const ordered = [...SHARDED_BUILD_FILES].sort(
    (left, right) => buildFileWeight(right) - buildFileWeight(left) || left.localeCompare(right),
  );
  for (const file of ordered) {
    let target = shards[0]!;
    for (const shard of shards) if (shard.weight < target.weight) target = shard;
    target.files.push(file);
    target.weight += buildFileWeight(file);
  }
  return shards.map((shard) => shard.files);
}

function assertBuildShardPartition(shards: readonly (readonly string[])[]): void {
  const assigned = shards.flat();
  const unique = new Set(assigned);
  if (unique.size !== assigned.length) {
    const duplicated = assigned.filter((file, index) => assigned.indexOf(file) !== index);
    throw new Error(
      `EVE_BUILD_SHARD would run ${[...new Set(duplicated)].join(", ")} more than once. A build scenario file belongs to exactly one shard.`,
    );
  }
  const missing = SHARDED_BUILD_FILES.filter((file) => !unique.has(file));
  if (missing.length > 0) {
    throw new Error(
      `EVE_BUILD_SHARD never runs ${missing.join(", ")}. Every build scenario file belongs to exactly one shard.`,
    );
  }
}

const BUILD_SHARD = parseBuildShard(process.env.EVE_BUILD_SHARD);

const BUILD_SHARD_FILES = (() => {
  if (BUILD_SHARD === undefined) return undefined;
  const shards = packBuildShardFiles(BUILD_SHARD[1]);
  assertBuildShardPartition(shards);
  return new Set(shards[BUILD_SHARD[0]] ?? []);
})();

function buildShardInclude(files: readonly string[]): string[] {
  if (BUILD_SHARD_FILES === undefined) return [...files];
  return files.filter((file) => BUILD_SHARD_FILES.has(file));
}

class WeightFirstSequencer extends BaseSequencer {
  override async sort(files: TestSpecification[]): Promise<TestSpecification[]> {
    return [...files].sort((left, right) => {
      const difference = buildFileWeight(right.moduleId) - buildFileWeight(left.moduleId);
      return difference === 0 ? left.moduleId.localeCompare(right.moduleId) : difference;
    });
  }
}

export default defineConfig({
  resolve: {
    alias: SCENARIO_ALIASES,
  },
  test: {
    globalSetup: ["./test/setup/sandbox-image.ts"],
    maxWorkers: 4,
    projects: [
      {
        extends: true,
        test: {
          environment: "node",
          include: ["test/framework-fixtures/**/*.test.ts"],
          name: "framework-fixtures",
          testTimeout: 300_000,
        },
      },
      {
        extends: true,
        test: {
          ...SCENARIO_TEST_OPTIONS,
          globalSetup: SCENARIO_TARBALL_GLOBAL_SETUP,
          include: buildShardInclude(FRAMEWORK_SCENARIO_FILES),
          name: "framework-builds",
        },
      },
      {
        extends: true,
        test: {
          ...SCENARIO_TEST_OPTIONS,
          globalSetup: SCENARIO_TARBALL_GLOBAL_SETUP,
          include: buildShardInclude(PRODUCTION_BUILD_SCENARIO_FILES),
          name: "production-build",
        },
      },
      {
        extends: true,
        test: {
          ...SCENARIO_TEST_OPTIONS,
          globalSetup: SCENARIO_TARBALL_GLOBAL_SETUP,
          include: buildShardInclude(PACKAGING_SCENARIO_FILES),
          name: "packaging",
        },
      },
    ],
    sequence: {
      sequencer: WeightFirstSequencer,
    },
  },
});
