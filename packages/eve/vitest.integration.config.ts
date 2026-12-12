import { globSync, readFileSync } from "node:fs";
import { availableParallelism } from "node:os";
import { relative } from "node:path";
import { fileURLToPath } from "node:url";

import { defineConfig } from "vitest/config";
import { BaseSequencer, type TestSpecification } from "vitest/node";

import { SHARED_STATE_USE_FORKS } from "./test/setup/shared-state-use.js";
import { isWorkflowIntegrationTest } from "./test/setup/workflow-use.js";
import { workspaceChannelPackages } from "./test/setup/workspace-channel-packages.js";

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
  "src/execution/session/edge-cases.integration.test.ts": 30_000,
  "src/execution/session/entry-prewarm.integration.test.ts": 9_000,
  "src/harness/hitl/hitl-evals.integration.test.ts": 22_000,
  "src/hosts/fenced/storage.integration.test.ts": 15_000,
  "src/hosts/local/cancellation-evals.integration.test.ts": 19_000,
  "src/hosts/local/subagents-evals.integration.test.ts": 23_000,
  "src/hosts/local/subagents-hitl-evals.integration.test.ts": 18_000,
  "src/hosts/local/workflow-tools-evals.integration.test.ts": 20_000,
  "src/internal/portable/portable.integration.test.ts": 16_000,
  "src/models/decide-evals.integration.test.ts": 13_000,
  "src/testing/session-host/workflow.integration.test.ts": 9_000,
  "test/channels/recall/conformance.integration.test.ts": 13_000,
};

function integrationWeight(path: string): number {
  return HEAVY_INTEGRATION_WEIGHTS_MS[path] ?? DEFAULT_INTEGRATION_WEIGHT_MS;
}

function compareByWeightThenPath(left: string, right: string): number {
  const weightDiff = integrationWeight(right) - integrationWeight(left);
  if (weightDiff !== 0) return weightDiff;
  if (left === right) return 0;
  return left < right ? -1 : 1;
}

function weightOfModule(moduleId: string): number {
  return integrationWeight(relative(ROOT, moduleId).replaceAll("\\", "/"));
}

class WeightFirstSequencer extends BaseSequencer {
  override async sort(files: TestSpecification[]): Promise<TestSpecification[]> {
    const sorted = await super.sort(files);
    return [...sorted].sort((left, right) => {
      const weightDiff = weightOfModule(right.moduleId) - weightOfModule(left.moduleId);
      if (weightDiff !== 0) return weightDiff;
      if (left.moduleId === right.moduleId) return 0;
      return left.moduleId < right.moduleId ? -1 : 1;
    });
  }
}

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

function lptShard(
  lists: ReadonlyArray<readonly string[]>,
  shard: readonly [number, number] | undefined,
): string[][] {
  if (shard === undefined) return lists.map((files) => [...files]);
  const [slot, total] = shard;
  const loads: number[] = Array.from({ length: total }, () => 0);
  const placed = new Map<string, number>();
  for (const file of lists.flat().sort(compareByWeightThenPath)) {
    let target = 0;
    for (let index = 1; index < total; index += 1) {
      if (loads[index]! < loads[target]!) target = index;
    }
    loads[target]! += integrationWeight(file);
    placed.set(file, target);
  }
  return lists.map((files) => files.filter((file) => placed.get(file) === slot));
}

const INTEGRATION_SHARD = parseShard(process.env.EVE_INTEGRATION_SHARD);

const SHARD_LISTS = lptShard(
  [fastIsolatedTests, fastSharedTests, workflowIsolatedTests, workflowSharedTests],
  INTEGRATION_SHARD,
);
const SHARD_FAST_ISOLATED = SHARD_LISTS[0]!;
const SHARD_FAST_SHARED = SHARD_LISTS[1]!;
const SHARD_WORKFLOW_ISOLATED = SHARD_LISTS[2]!;
const SHARD_WORKFLOW_SHARED = SHARD_LISTS[3]!;

const PROJECT_SPECS: ReadonlyArray<readonly [string, string[], boolean, boolean]> = [
  ["integration-fast-isolated", SHARD_FAST_ISOLATED, true, false],
  ["integration-fast-shared", SHARD_FAST_SHARED, false, false],
  ["integration-workflow-isolated", SHARD_WORKFLOW_ISOLATED, true, true],
  ["integration-workflow-shared", SHARD_WORKFLOW_SHARED, false, true],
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
