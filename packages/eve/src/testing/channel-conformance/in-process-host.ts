import type { Runtime } from "#channel/types.js";
import type { RuntimeCompiledArtifactsSource } from "#runtime/compiled-artifacts-source.js";
import { createTestInProcessRuntime } from "#testing/workflow-emulator/runtime.js";

import { questionWorkflowBodies } from "./question-workflows.js";

export type ConformanceHostKind = "workflow" | "in-process";

export interface ConformanceHost {
  readonly kind: ConformanceHostKind;
  readonly runtime: Runtime;
  addressClaimed(continuationToken: string): Promise<boolean>;
  runningSteps(sessionId: string): Promise<string[]>;
  settled(): Promise<void>;
  cancelRunOutsideEve(sessionId: string): Promise<void>;
  dispose(): Promise<void>;
}

const IN_PROCESS_CALLBACK_BASE_URL = "http://conformance.in-process";

export function inProcessConformanceHost(
  compiledArtifactsSource: RuntimeCompiledArtifactsSource,
): ConformanceHost {
  const runtime = createTestInProcessRuntime(
    { compiledArtifactsSource },
    {
      callbackBaseUrl: IN_PROCESS_CALLBACK_BASE_URL,
      deliveries: "immediate",
    },
  );
  for (const { body, workflowId } of questionWorkflowBodies())
    runtime.registerWorkflow(workflowId, body);
  return {
    kind: "in-process",
    runtime,
    addressClaimed: async (continuationToken) => runtime.holds(continuationToken),
    runningSteps: async (sessionId) =>
      runtime.stepsRunning(sessionId) > 0 ? ["turn step (running)"] : [],
    settled: () => runtime.idle(),
    cancelRunOutsideEve: async () => {
      throw new Error("An in-process session has no run to cancel outside eve.");
    },
    dispose: () => runtime.dispose(),
  };
}
