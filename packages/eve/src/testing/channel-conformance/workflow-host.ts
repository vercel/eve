import { getRun, getWorld } from "#hosts/workflow/runtime/runtime.js";
import { createDualHostedRuntime } from "#hosts/world/hosted-runtime.js";
import type { RuntimeCompiledArtifactsSource } from "#execution/session/runtime-artifacts-source.js";
import { currentTestWorld } from "#testing/workflow-test-world.js";

import type { ConformanceHost } from "./in-process-host.js";

const TERMINAL_STEP_STATUSES = new Set(["completed", "failed", "cancelled"]);
const WORLD_ACTOR_LOG_STEPS = new Set(["eve.checkpoint", "eve.delta"]);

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
      const running: string[] = [];
      if (runtime.stepsRunning(sessionId) > 0) running.push("world actor slice (running)");
      const world = await getWorld();
      const steps = await world.steps.list({ resolveData: "none", runId: sessionId });
      for (const step of steps.data) {
        if (!TERMINAL_STEP_STATUSES.has(step.status) && !WORLD_ACTOR_LOG_STEPS.has(step.stepName)) {
          running.push(`${step.stepName} (${step.status})`);
        }
      }
      return running;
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
