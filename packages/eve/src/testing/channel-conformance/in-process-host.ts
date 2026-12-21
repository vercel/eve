import type { Runtime } from "#channel/types.js";
import { createCompiledTestRuntime } from "#testing/session-host/compiled-session.js";
import type { RuntimeCompiledArtifactsSource } from "#execution/session/runtime-artifacts-source.js";
import type { TestHostKind } from "#testing/test-host-kind.js";

export interface ConformanceHost {
  readonly kind: TestHostKind;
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
  const runtime = createCompiledTestRuntime(
    { compiledArtifactsSource },
    { callbackBaseUrl: IN_PROCESS_CALLBACK_BASE_URL },
  );
  return {
    addressClaimed: async (continuationToken) =>
      runtime.holds(continuationToken) ||
      (await runtime.resolveContinuation(continuationToken)) !== undefined,
    cancelRunOutsideEve: async () => {
      throw new Error("An in-process session has no run to cancel outside eve.");
    },
    dispose: () => runtime.dispose(),
    kind: "in-process",
    runningSteps: async (sessionId) =>
      runtime.stepsRunning(sessionId) > 0 ? ["turn step (running)"] : [],
    runtime,
    settled: () => runtime.idle(),
  };
}
