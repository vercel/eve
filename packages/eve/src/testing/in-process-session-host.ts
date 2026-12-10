import type { Runtime } from "#channel/types.js";
import { sessionLineStore } from "#execution/hosts.js";
import type { InitialWorkflowEntryInput } from "#execution/session/entry-input.js";
import { createLocalRuntime } from "#hosts/local/runtime.js";
import { createBundledRuntimeCompiledArtifactsSource } from "#runtime/compiled-artifacts-source.js";
import { batchedDeliveries } from "#testing/workflow-emulator/deliveries.js";
import { workflowStepHost } from "#testing/workflow-emulator/runtime.js";
import {
  createFaultedStepAttempts,
  type StepFaults,
} from "#testing/workflow-emulator/step-faults.js";
import type { WorkflowBody } from "#tools/workflow-body.js";

const TEST_CALLBACK_BASE_URL = "http://test-session.in-process";

export interface TestSessionRun {
  readonly runId: string;
  readonly readable: ReadableStream<Uint8Array>;
  cancel(): Promise<void>;
  readonly runtime: Runtime;
}

export interface InProcessTestSessionRun extends TestSessionRun {
  flushDeliveries(): Promise<void>;
  waitForTurnStepIdle(): Promise<void>;
}

export interface TestSessionOptions {
  readonly callbackBaseUrl?: string;
  readonly workflows?: readonly WorkflowBody[];
  readonly stepFaults?: StepFaults;
}

export async function startInProcessTestSession(
  entry: InitialWorkflowEntryInput,
  options: TestSessionOptions = {},
): Promise<InProcessTestSessionRun> {
  const deliveries = batchedDeliveries();
  const baseStepHost = workflowStepHost({
    deliveries: "immediate",
    ...(options.stepFaults !== undefined && {
      stepAttempts: createFaultedStepAttempts(options.stepFaults),
    }),
  });
  let sessionId = "";
  let inFlightTurnSteps = 0;
  const turnIdleWaiters = new Set<() => void>();
  const stepHost: typeof baseStepHost = {
    ...baseStepHost,
    deliveries,
    async run(step, input, sessionWritable, body) {
      const tracked =
        step.name === "turnStep" && (sessionId === "" || step.sessionId === sessionId);
      if (tracked) inFlightTurnSteps += 1;
      try {
        return await baseStepHost.run(step, input, sessionWritable, body);
      } finally {
        if (tracked) {
          inFlightTurnSteps -= 1;
          if (inFlightTurnSteps === 0) {
            for (const wake of [...turnIdleWaiters]) {
              turnIdleWaiters.delete(wake);
              wake();
            }
          }
        }
      }
    },
  };
  const runtime = createLocalRuntime(
    { compiledArtifactsSource: createBundledRuntimeCompiledArtifactsSource() },
    {
      callbackBaseUrl: options.callbackBaseUrl ?? TEST_CALLBACK_BASE_URL,
      stepHost,
    },
  );
  for (const { body, workflowId } of options.workflows ?? [])
    runtime.registerWorkflow(workflowId, body);
  const { ownerDeploymentId: _, ...initial } = entry;
  ({ sessionId } = await runtime.startEntry(initial));
  return {
    runId: sessionId,
    readable: sessionLineStore(sessionId).readable(sessionId),
    cancel: () => runtime.dispose(),
    flushDeliveries: () => deliveries.heard(),
    waitForTurnStepIdle: () =>
      inFlightTurnSteps === 0
        ? Promise.resolve()
        : new Promise<void>((resolve) => {
            turnIdleWaiters.add(resolve);
          }),
    runtime,
  };
}
