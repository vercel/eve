import { defineConfig } from "vitest/config";

import {
  PUBLIC_TYPES_SCENARIO_FILES,
  SCENARIO_ALIASES,
  SCENARIO_TARBALL_GLOBAL_SETUP,
  SCENARIO_TEST_OPTIONS,
} from "./vitest.scenario-shared.ts";

export default defineConfig({
  resolve: {
    alias: SCENARIO_ALIASES,
  },
  test: {
    ...SCENARIO_TEST_OPTIONS,
    globalSetup: SCENARIO_TARBALL_GLOBAL_SETUP,
    include: PUBLIC_TYPES_SCENARIO_FILES,
    maxWorkers: 4,
  },
});
