import { mkdir } from "node:fs/promises";
import { join } from "node:path";

import type { Harness } from "../core/harness.ts";

/**
 * Runs each task's reference `solution/solve.sh`. Validates the runner and
 * verifier end to end without a model, and gives the reward ceiling a real
 * harness is measured against.
 */
export function createOracleHarness(): Harness {
  return {
    name: "oracle",
    async prepare(ctx) {
      const dir = join(ctx.cacheDir, "bundles", "oracle");
      await mkdir(dir, { recursive: true });
      return { dir };
    },
    stage: (ctx) => [join(ctx.taskDir, "solution")],
    // Harbor solutions may address sibling files through the canonical /solution mount.
    command: (ctx) =>
      `rm -rf /solution && cp -R ${ctx.installDir}/solution /solution && bash /solution/solve.sh`,
    env: () => ({}),
  };
}
