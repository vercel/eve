import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defineEvalConfig } from "eve/evals";

export default defineEvalConfig({
  maxConcurrency: 1,
  timeoutMs: 120_000,
  async setup() {
    const tempDir = await mkdtemp(join(tmpdir(), "eve-support-eval-"));
    const previousStorePath = process.env.SUPPORT_STORE_PATH;
    process.env.SUPPORT_STORE_PATH = join(tempDir, "support-store.json");
    return { tempDir, previousStorePath };
  },
  async teardown(context) {
    if (!context) return;
    if (context.previousStorePath === undefined) {
      delete process.env.SUPPORT_STORE_PATH;
    } else {
      process.env.SUPPORT_STORE_PATH = context.previousStorePath;
    }
    await rm(context.tempDir, { recursive: true, force: true });
  },
});
