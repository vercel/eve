import type { Runtime } from "#channel/types.js";
import { sessionLineStore } from "#execution/hosts.js";
import type { InitialWorkflowEntryInput } from "#execution/session/entry-input.js";
import { createBundledRuntimeCompiledArtifactsSource } from "#runtime/compiled-artifacts-source.js";
import { createTestInProcessRuntime } from "#testing/workflow-emulator/runtime.js";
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

export interface TestSessionOptions {
  readonly callbackBaseUrl?: string;
  readonly workflows?: readonly WorkflowBody[];
  readonly stepFaults?: StepFaults;
}

export async function startInProcessTestSession(
  entry: InitialWorkflowEntryInput,
  options: TestSessionOptions = {},
): Promise<TestSessionRun> {
  const runtime = createTestInProcessRuntime(
    { compiledArtifactsSource: createBundledRuntimeCompiledArtifactsSource() },
    {
      callbackBaseUrl: options.callbackBaseUrl ?? TEST_CALLBACK_BASE_URL,
      ...(options.stepFaults !== undefined && {
        stepAttempts: createFaultedStepAttempts(options.stepFaults),
      }),
    },
  );
  for (const { body, workflowId } of options.workflows ?? [])
    runtime.registerWorkflow(workflowId, body);
  const { ownerDeploymentId: _, ...initial } = entry;
  const { sessionId } = await runtime.startEntry(initial);
  return {
    runId: sessionId,
    readable: sessionLineStore(sessionId).readable(sessionId),
    cancel: () => runtime.dispose(),
    runtime,
  };
}
