#!/usr/bin/env node
/**
 * CI lint that fails if a `packages/eve/test/fixtures/` tree appears.
 * Committed fixture trees are not allowed: scenario-tier app content is
 * defined as inline `ScenarioAppDescriptor` objects under
 * `packages/eve/src/internal/testing/scenario-apps/`.
 */
import { existsSync } from "node:fs";
import { resolve } from "node:path";

if (!existsSync(resolve(import.meta.dirname, "../packages/eve/test/fixtures"))) {
  process.stdout.write("[eve:guard] ok — packages/eve/test/fixtures/ does not exist.\n");
} else {
  process.stderr.write(
    [
      "[eve:guard] FAIL: packages/eve/test/fixtures/ exists.",
      "",
      "Committed fixture trees are not allowed in this repo.",
      "Add new scenario-tier app content as a `ScenarioAppDescriptor` under",
      "`packages/eve/src/internal/testing/scenario-apps/` and materialize it with",
      "`materializeScenarioApp()` / `useScenarioApp()` from `src/internal/testing/scenario-app.ts`.",
      "",
    ].join("\n"),
  );
  process.exit(1);
}
