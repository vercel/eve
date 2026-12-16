import { createWorkflowRuntime } from "#hosts/workflow/runtime/workflow-runtime.js";
import type { InitialWorkflowEntryInput } from "#execution/session/entry-input.js";
import { workflowEntry } from "#hosts/workflow/session/entry.js";
import { createBundledRuntimeCompiledArtifactsSource } from "#runtime/compiled-artifacts-source.js";
import {
  startInProcessTestSession,
  type TestSessionOptions,
  type TestSessionRun,
} from "#testing/in-process-session-host.js";
import type { TestHostKind } from "#testing/test-host-kind.js";
import { startSessionOwner } from "#testing/workflow-test-helpers.js";

export type { TestHostKind, TestSessionOptions, TestSessionRun };

export async function startTestSession(
  host: TestHostKind,
  entry: InitialWorkflowEntryInput,
  options: TestSessionOptions = {},
): Promise<TestSessionRun> {
  if (host === "workflow") {
    if (options.stepFaults !== undefined)
      throw new Error("Step faults are the in-process host's; Workflow's steps fail on their own.");
    const run = await startSessionOwner(workflowEntry, [entry]);
    const runtime = createWorkflowRuntime({
      compiledArtifactsSource: createBundledRuntimeCompiledArtifactsSource(),
    });
    return { runId: run.runId, readable: run.readable, cancel: () => run.cancel(), runtime };
  }
  return await startInProcessTestSession(entry, options);
}
