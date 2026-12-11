import { e2eJudgeModel } from "@eve-e2e/config";
import { defineEvalConfig } from "eve/evals";

import { startRegistryServer } from "./self-modification/registry-server";
import {
  cleanupRetainedCheckoutLock,
  recoverStaleCheckoutLock,
  waitForSelfModificationCleanup,
} from "./self-modification/harness";

export default defineEvalConfig({
  judge: { model: e2eJudgeModel() },
  maxConcurrency: 1,
  timeoutMs: 360_000,
  async setup() {
    await recoverStaleCheckoutLock();
    return await startRegistryServer();
  },
  async teardown(stop) {
    try {
      await waitForSelfModificationCleanup();
      await cleanupRetainedCheckoutLock();
    } finally {
      await stop?.();
    }
  },
});
