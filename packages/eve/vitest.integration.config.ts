import { closeSync, globSync, openSync, readFileSync, readSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { defineConfig } from "vitest/config";

import { SHARED_STATE_USE } from "./test/setup/shared-state-use.js";
import { isWorkflowIntegrationTest } from "./test/setup/workflow-use.js";
import { workspaceChannelPackages } from "./test/setup/workspace-channel-packages.js";

import {
  createWorkflowVitestAliases,
  workflow,
} from "./src/internal/testing/workflow-vitest-plugin.js";

const INTEGRATION_TESTS = ["src/**/*.integration.test.ts", "test/**/*.integration.test.ts"];
const LINUX_ONLY_MARKER = "// @linux-only:";
const ROOT = fileURLToPath(new URL(".", import.meta.url));

function integrationTestFiles(): string[] {
  return globSync(INTEGRATION_TESTS, { cwd: ROOT }).map((file) => file.replaceAll("\\", "/"));
}

function linuxOnlyIntegrationTests(): string[] {
  const head = Buffer.alloc(512);
  return integrationTestFiles()
    .filter((file) => {
      const fd = openSync(ROOT + file, "r");
      const firstLine = head.toString("utf8", 0, readSync(fd, head, 0, head.length, 0));
      closeSync(fd);
      if (!firstLine.startsWith(LINUX_ONLY_MARKER)) return false;
      const reason = firstLine.slice(LINUX_ONLY_MARKER.length).split("\n", 1)[0]!.trim();
      if (reason === "") throw new Error(`${file} is marked Linux-only without a reason.`);
      return true;
    })
    .sort();
}

const linuxOnlyTests = linuxOnlyIntegrationTests();
if (linuxOnlyTests.length === 0) {
  throw new Error(
    `No integration test file starts with "${LINUX_ONLY_MARKER} <reason>", so Windows CI would run every file. Restore the markers or remove the Windows exclusion.`,
  );
}

const fastIsolatedTests: string[] = [];
const fastSharedTests: string[] = [];
const workflowIsolatedTests: string[] = [];
const workflowSharedTests: string[] = [];

for (const file of integrationTestFiles().sort()) {
  const source = readFileSync(ROOT + file, "utf8");
  const isolated = SHARED_STATE_USE.test(source);
  const usesWorkflow = isWorkflowIntegrationTest(file, source);
  if (usesWorkflow) {
    (isolated ? workflowIsolatedTests : workflowSharedTests).push(file);
  } else {
    (isolated ? fastIsolatedTests : fastSharedTests).push(file);
  }
}

const EXCLUDE = [
  "**/node_modules/**",
  "test/scenarios/**",
  ...(process.platform === "win32"
    ? ["**/conformance*.integration.test.ts", ...linuxOnlyTests]
    : []),
];

const FAST_SETUP_FILES = [
  "./src/internal/testing/reset-test-realm.ts",
  "./test/setup/mock-ai-gateway.ts",
];
const WORKFLOW_SETUP_FILES = [...FAST_SETUP_FILES, "./test/setup/workflow-setup.ts"];

export default defineConfig({
  resolve: {
    alias: [
      ...workspaceChannelPackages,
      ...createWorkflowVitestAliases(),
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
    env: { EVE_CHECK_SESSION_EVENTS: "1" },
    environment: "node",
    server: {
      deps: {
        inline: [/@beeper\/chat-adapter-matrix/u],
      },
    },
    testTimeout: 30_000,
    projects: [
      {
        extends: true,
        test: {
          name: "integration-fast-isolated",
          include: fastIsolatedTests,
          exclude: EXCLUDE,
          setupFiles: FAST_SETUP_FILES,
        },
      },
      {
        extends: true,
        test: {
          name: "integration-fast-shared",
          include: fastSharedTests,
          exclude: EXCLUDE,
          isolate: false,
          setupFiles: [
            "./src/internal/testing/reset-test-realm.ts",
            "./test/setup/shared-state-guard.ts",
            "./test/setup/mock-ai-gateway.ts",
          ],
        },
      },
      {
        extends: true,
        plugins: [workflow()],
        test: {
          name: "integration-workflow-isolated",
          include: workflowIsolatedTests,
          exclude: EXCLUDE,
          setupFiles: WORKFLOW_SETUP_FILES,
        },
      },
      {
        extends: true,
        plugins: [workflow()],
        test: {
          name: "integration-workflow-shared",
          include: workflowSharedTests,
          exclude: EXCLUDE,
          isolate: false,
          setupFiles: [
            "./src/internal/testing/reset-test-realm.ts",
            "./test/setup/shared-state-guard.ts",
            "./test/setup/mock-ai-gateway.ts",
            "./test/setup/workflow-setup.ts",
          ],
        },
      },
    ],
  },
});
