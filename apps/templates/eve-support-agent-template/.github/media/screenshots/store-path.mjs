import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * Where the screenshot server keeps its demo store, outside the template: a private temp
 * directory created per run (mkdtemp is 0700 and unpredictable), shared with the spawned server.
 */
process.env.SCREENSHOT_STORE_PATH ??= join(
  mkdtempSync(join(tmpdir(), "eve-support-agent-template-screenshots-")),
  "store.json",
);
export const STORE_PATH = process.env.SCREENSHOT_STORE_PATH;
