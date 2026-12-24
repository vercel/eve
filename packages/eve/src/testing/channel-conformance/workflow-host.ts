import { sessionInboxHookToken } from "#shared/session-inbox-address.js";
import { getRun, getWorld } from "#hosts/workflow/runtime/runtime.js";
import { createWorkflowRuntime } from "#hosts/workflow/runtime/workflow-runtime.js";
import type { RuntimeCompiledArtifactsSource } from "#execution/session/runtime-artifacts-source.js";
import { currentTestWorld } from "#testing/workflow-test-world.js";

import type { ConformanceHost } from "./in-process-host.js";

const TERMINAL_STEP_STATUSES = new Set(["completed", "failed", "cancelled"]);

export function workflowConformanceHost(
  compiledArtifactsSource: RuntimeCompiledArtifactsSource,
): ConformanceHost {
  return {
    kind: "workflow",
    runtime: createWorkflowRuntime({ compiledArtifactsSource }),
    async addressClaimed(continuationToken) {
      const world = await getWorld();
      return await world.hooks.getByToken(sessionInboxHookToken(continuationToken)).then(
        () => true,
        () => false,
      );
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
    dispose: async () => {},
  };
}
