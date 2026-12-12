import { globSync, readFileSync } from "node:fs";
import { availableParallelism } from "node:os";
import { fileURLToPath } from "node:url";

import { defineConfig } from "vitest/config";

import { SHARED_STATE_USE_FORKS } from "./test/setup/shared-state-use.js";
import { isWorkflowIntegrationTest } from "./test/setup/workflow-use.js";
import { workspaceChannelPackages } from "./test/setup/workspace-channel-packages.js";

import { workflow } from "./src/testing/workflow-vitest-plugin.js";

const INTEGRATION_TESTS = ["src/**/*.integration.test.ts", "test/**/*.integration.test.ts"];
const LINUX_ONLY_MARKER = "// @linux-only:";
const ROOT = fileURLToPath(new URL(".", import.meta.url));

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

function parseShard(raw: string | undefined): readonly [number, number] | undefined {
  if (raw === undefined || raw === "") return undefined;
  const match = /^(\d+)\/(\d+)$/.exec(raw.trim());
  if (match === null) throw new Error(`Invalid EVE_INTEGRATION_SHARD: ${raw}`);
  const index = Number(match[1]);
  const total = Number(match[2]);
  if (total < 1 || index < 1 || index > total) {
    throw new Error(`Invalid EVE_INTEGRATION_SHARD: ${raw}`);
  }
  return [index - 1, total];
}

function roundRobinShard(
  files: readonly string[],
  shard: readonly [number, number] | undefined,
): string[] {
  if (shard === undefined) return [...files];
  const [slot, total] = shard;
  return files.filter((_, index) => index % total === slot);
}

const INTEGRATION_SHARD = parseShard(process.env.EVE_INTEGRATION_SHARD);

const PROJECT_SPECS: ReadonlyArray<readonly [string, string[], boolean, boolean]> = [
  ["integration-fast-isolated", roundRobinShard(fastIsolatedTests, INTEGRATION_SHARD), true, false],
  ["integration-fast-shared", roundRobinShard(fastSharedTests, INTEGRATION_SHARD), false, false],
  [
    "integration-workflow-isolated",
    roundRobinShard(workflowIsolatedTests, INTEGRATION_SHARD),
    true,
    true,
  ],
  [
    "integration-workflow-shared",
    roundRobinShard(workflowSharedTests, INTEGRATION_SHARD),
    false,
    true,
  ],
];

export default defineConfig({
  resolve: {
    alias: [
      ...workspaceChannelPackages,
      {
        find: /^#compiled\/(.+)\.js$/,
        replacement: new URL("./.generated/compiled/$1.js", import.meta.url).pathname,
      },
      {
        find: /^#(.+)\.js$/,
        replacement: new URL("./src/$1.ts", import.meta.url).pathname,
      },
    ],
  },
  test: {
    env: {
      EVE_CHECK_SESSION_EVENTS: "1",
      RAYON_NUM_THREADS: process.env.RAYON_NUM_THREADS ?? "2",
    },
    environment: "node",
    globalSetup: ["./test/setup/sandbox-image.ts"],
    hookTimeout: 60_000,
    maxWorkers: Math.min(4, Math.max(1, Math.floor(availableParallelism() / 2))),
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
        plugins: useWorkflow ? [workflow()] : [],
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
