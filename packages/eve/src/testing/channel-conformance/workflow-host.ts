import { getRun, getWorld } from "#hosts/workflow/runtime/runtime.js";
import { createDualHostedRuntime } from "#hosts/world/hosted-runtime.js";
import type { RuntimeCompiledArtifactsSource } from "#execution/session/runtime-artifacts-source.js";
import { currentTestWorld } from "#testing/workflow-test-world.js";

import type { ConformanceHost } from "./in-process-host.js";

const TERMINAL_STEP_STATUSES = new Set(["completed", "failed", "cancelled"]);

export function workflowConformanceHost(
  compiledArtifactsSource: RuntimeCompiledArtifactsSource,
): ConformanceHost {
  const runtime = createDualHostedRuntime({ compiledArtifactsSource });
  return {
    kind: "workflow",
    runtime,
    async addressClaimed(continuationToken) {
      return (await runtime.resolveContinuation(continuationToken)) !== undefined;
    },
    async runningSteps(sessionId) {
      const world = await getWorld();
      const steps = await world.steps.list({ resolveData: "none", runId: sessionId });
      return steps.data
        .filter((step) => !TERMINAL_STEP_STATUSES.has(step.status))
        .map((step) => `${step.stepName} (${step.status})`);
    },
    settled: () => currentTestWorld().idle(),
    async cancelRunOutsideEve(sessionId) {
      await getRun(sessionId).cancel();
    },
    dispose: async () => {
      await runtime.close();
    },
  };
}
