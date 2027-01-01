import { existsSync, globSync, readdirSync, readFileSync } from "node:fs";
import { availableParallelism } from "node:os";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";

import { defineConfig } from "vitest/config";

import { isBareSpecifier, parsePackageName, specifierToFacadeId } from "./scripts/rolldown.mjs";
import vendorPolicy from "./vendor.policy.mjs";

import { SHARED_STATE_USE_FORKS } from "./test/setup/shared-state-use.js";
import { isWorkflowIntegrationTest } from "./test/setup/workflow-use.js";
import { workspaceChannelPackages } from "./test/setup/workspace-channel-packages.js";
import { createWeightFirstSequencer, lptShardLists, parseShard } from "./vitest.shard.ts";

import { workflow } from "./src/testing/workflow-vitest-plugin.js";

const INTEGRATION_TESTS = ["src/**/*.integration.test.ts", "test/**/*.integration.test.ts"];
const LINUX_ONLY_MARKER = "// @linux-only:";
const ROOT = fileURLToPath(new URL(".", import.meta.url));

const DEFAULT_INTEGRATION_WEIGHT_MS = 1_000;

const HEAVY_INTEGRATION_WEIGHTS_MS: Readonly<Record<string, number>> = {
  "src/channels/chat-sdk/conformance.integration.test.ts": 6_000,
  "src/channels/chat-sdk/registry-templates.integration.test.ts": 9_000,
  "src/channels/discord/conformance.integration.test.ts": 10_000,
  "src/channels/linq/conformance.integration.test.ts": 13_000,
  "src/cli/dev/in-process-dev.integration.test.ts": 24_000,
  "src/embed/load-agent-parity.integration.test.ts": 20_000,
  "src/embed/load-agent.integration.test.ts": 22_000,
  "src/embed/watch-agent.integration.test.ts": 11_000,
  "src/execution/session-stranded.integration.test.ts": 18_000,
  "src/execution/session/entry-prewarm.integration.test.ts": 9_000,
  "src/hosts/fenced/storage.integration.test.ts": 15_000,
  "src/hosts/local/cancellation-evals.integration.test.ts": 4_000,
  "src/hosts/local/subagents-evals.integration.test.ts": 5_000,
  "src/hosts/local/workflow-tools-evals.integration.test.ts": 4_000,
  "src/internal/portable/portable.integration.test.ts": 16_000,
  "src/schedules/multi-app-schedule-collections.integration.test.ts": 10_000,
  "src/testing/session-host/workflow.integration.test.ts": 9_000,
  "test/channels/recall/conformance.integration.test.ts": 13_000,
};

function integrationWeight(path: string): number {
  return HEAVY_INTEGRATION_WEIGHTS_MS[path] ?? DEFAULT_INTEGRATION_WEIGHT_MS;
}

const WeightFirstSequencer = createWeightFirstSequencer((moduleId) =>
  integrationWeight(relative(ROOT, moduleId).replaceAll("\\", "/")),
);

const linuxOnlyTests: string[] = [];
const fastIsolatedTests: string[] = [];
const fastSharedTests: string[] = [];
const workflowIsolatedTests: string[] = [];
const workflowSharedTests: string[] = [];

const ALWAYS_ISOLATED_INTEGRATION = new Set(["src/cli/dev/tui/setup-issues.integration.test.ts"]);

for (const file of globSync(INTEGRATION_TESTS, { cwd: ROOT })
  .map((entry) => entry.replaceAll("\\", "/"))
  .sort()) {
  const source = readFileSync(ROOT + file, "utf8");
  if (source.startsWith(LINUX_ONLY_MARKER)) {
    const reason = source.slice(LINUX_ONLY_MARKER.length).split("\n", 1)[0]!.trim();
    if (reason === "") throw new Error(`${file} is marked Linux-only without a reason.`);
    linuxOnlyTests.push(file);
  }
  const isolated = ALWAYS_ISOLATED_INTEGRATION.has(file) || SHARED_STATE_USE_FORKS.test(source);
  const usesWorkflow = isWorkflowIntegrationTest(file, source);
  if (usesWorkflow) {
    (isolated ? workflowIsolatedTests : workflowSharedTests).push(file);
  } else {
    (isolated ? fastIsolatedTests : fastSharedTests).push(file);
  }
}

if (linuxOnlyTests.length === 0) {
  throw new Error(
    `No integration test file starts with "${LINUX_ONLY_MARKER} <reason>", so Windows CI would run every file. Restore the markers or remove the Windows exclusion.`,
  );
}

const EXCLUDE = [
  "**/node_modules/**",
  "test/scenarios/**",
  ...(process.platform === "win32"
    ? ["**/conformance*.integration.test.ts", ...linuxOnlyTests]
    : []),
];

const ISOLATED_SETUP_FILES = [
  "./test/setup/stall-diagnostics.ts",
  "./src/testing/reset-test-realm.ts",
  "./test/setup/mock-ai-gateway.ts",
];
const SHARED_SETUP_FILES = [
  "./test/setup/stall-diagnostics.ts",
  "./src/testing/reset-test-realm.ts",
  "./test/setup/shared-state-guard.ts",
  "./test/setup/mock-ai-gateway.ts",
];

const INTEGRATION_SHARD = parseShard(process.env.EVE_INTEGRATION_SHARD, "EVE_INTEGRATION_SHARD");

const [SHARD_FAST_ISOLATED, SHARD_FAST_SHARED] = lptShardLists(
  [fastIsolatedTests, fastSharedTests],
  INTEGRATION_SHARD,
  integrationWeight,
  "EVE_INTEGRATION_SHARD",
) as [string[], string[]];
const [SHARD_WORKFLOW_ISOLATED, SHARD_WORKFLOW_SHARED] = lptShardLists(
  [workflowIsolatedTests, workflowSharedTests],
  INTEGRATION_SHARD,
  integrationWeight,
  "EVE_INTEGRATION_SHARD",
) as [string[], string[]];

const PROJECT_SPECS: ReadonlyArray<readonly [string, string[], boolean, boolean]> = [
  ["integration-fast-isolated", SHARD_FAST_ISOLATED, true, false],
  ["integration-fast-shared", SHARD_FAST_SHARED, false, false],
  ["integration-workflow-isolated", SHARD_WORKFLOW_ISOLATED, true, true],
  ["integration-workflow-shared", SHARD_WORKFLOW_SHARED, false, true],
];

const VENDOR_DIST_EXCLUDED_SPECIFIERS = new Set([
  "@ai-sdk/provider",
  "@modelcontextprotocol/server",
  "@photon-ai/chat-adapter-imessage",
  "@workflow/core/serialization",
  "@workflow/world",
  "jose",
]);

function normalizeFilesystemPath(rawPath: string): string {
  const withoutQuery = rawPath.split(/[?#]/u, 1)[0] ?? rawPath;
  const slashed = withoutQuery.replaceAll("\\", "/");
  const normalized = /^\/[A-Za-z]:\//u.test(slashed) ? slashed.slice(1) : slashed;
  return process.platform === "win32" ? normalized.toLowerCase() : normalized;
}

function createVendorDistParityPlugin() {
  if (process.env.EVE_TEST_VENDOR_DIST !== "1") return [];
  const vendorDir = join(ROOT, "dist", "vendor");
  if (!existsSync(vendorDir)) {
    throw new Error(
      `EVE_TEST_VENDOR_DIST=1 requires ${vendorDir}. Run "pnpm --filter eve build" first.`,
    );
  }
  const emittedFacades = new Set(readdirSync(vendorDir).filter((file) => file.endsWith(".js")));
  if (emittedFacades.size === 0) {
    throw new Error(
      `EVE_TEST_VENDOR_DIST=1 found no facades in ${vendorDir}. Run "pnpm --filter eve build" first.`,
    );
  }
  const vendoredPackages = new Set<string>(vendorPolicy.vendored);
  const rootNormalized = `${normalizeFilesystemPath(ROOT).replace(/\/$/u, "")}/`;
  const vendorRootNormalized = `${normalizeFilesystemPath(vendorDir).replace(/\/$/u, "")}/`;
  return [
    {
      name: "eve:test-vendor-dist-parity",
      enforce: "pre" as const,
      resolveId(source: string, importer: string | undefined) {
        if (!isBareSpecifier(source) || VENDOR_DIST_EXCLUDED_SPECIFIERS.has(source)) return null;
        if (!vendoredPackages.has(parsePackageName(source))) return null;
        const facadeFile = `${specifierToFacadeId(source, vendorPolicy.extraEntries)}.js`;
        if (!emittedFacades.has(facadeFile)) return null;
        if (importer !== undefined) {
          const normalizedImporter = normalizeFilesystemPath(importer);
          if (
            normalizedImporter.startsWith(vendorRootNormalized) ||
            normalizedImporter.includes("/node_modules/") ||
            !normalizedImporter.startsWith(rootNormalized)
          ) {
            return null;
          }
        }
        return join(vendorDir, facadeFile).replaceAll("\\", "/");
      },
    },
  ];
}

const vendorDistPlugins = createVendorDistParityPlugin();

export default defineConfig({
  resolve: {
    alias: [
      ...workspaceChannelPackages,
      {
        find: /^#(.+)\.js$/,
        replacement: new URL("./src/$1.ts", import.meta.url).pathname,
      },
    ],
  },
  test: {
    env: {
      EVE_CHECK_SESSION_EVENTS: "1",
      EVE_DEVELOPMENT_LINUX_DOCKER_AVAILABLE: "0",
      RAYON_NUM_THREADS: process.env.RAYON_NUM_THREADS ?? "2",
    },
    environment: "node",
    globalSetup: ["./test/setup/gateway-model-ids.ts"],
    hookTimeout: 60_000,
    maxWorkers: Math.min(4, Math.max(1, Math.floor(availableParallelism() / 2))),
    sequence: { sequencer: WeightFirstSequencer },
    server: {
      deps: {
        inline: [/@beeper\/chat-adapter-matrix/u],
      },
    },
    teardownTimeout: 30_000,
    testTimeout: 30_000,
    projects: PROJECT_SPECS.map(([name, include, isolated, useWorkflow]) => {
      const baseSetup = isolated ? ISOLATED_SETUP_FILES : SHARED_SETUP_FILES;
      return {
        extends: true as const,
        plugins: [...vendorDistPlugins, ...(useWorkflow ? [workflow()] : [])],
        test: {
          name,
          include,
          exclude: EXCLUDE,
          isolate: isolated,
          setupFiles: useWorkflow ? baseSetup : [...baseSetup, "./test/setup/no-workflow-world.ts"],
        },
      };
    }),
  },
});
