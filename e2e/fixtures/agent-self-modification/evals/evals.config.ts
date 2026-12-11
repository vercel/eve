import { e2eJudgeModel } from "@eve-e2e/config";
import { defineEvalConfig } from "eve/evals";

import { startRegistryServer } from "./self-modification/registry-server";
import { waitForSelfModificationCleanup } from "./self-modification/harness";

export default defineEvalConfig({
  judge: { model: e2eJudgeModel() },
  maxConcurrency: 1,
  timeoutMs: 360_000,
  setup: startRegistryServer,
  async teardown(stop) {
    try {
      await waitForSelfModificationCleanup();
    } finally {
      await stop?.();
    }
  },
});
