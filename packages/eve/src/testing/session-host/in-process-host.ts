import type { Runtime } from "#channel/types.js";
import { sessionLineStore } from "#execution/hosts.js";
import type { InitialWorkflowEntryInput } from "#execution/session/entry-input.js";
import { createBundledRuntimeCompiledArtifactsSource } from "#runtime/compiled-artifacts-source.js";
import { createFencedTestRuntime, type FencedTestRuntime } from "#testing/fenced-test-runtime.js";
import type { StoredWait } from "#testing/local-world-database.js";
import type { TestHostKind } from "#testing/test-host-kind.js";
import type { WorkflowBody } from "#tools/workflow-body.js";

const IN_PROCESS_CALLBACK_BASE_URL = "http://session-host.in-process";

export interface StepAttempt {
  readonly name: string;
  readonly sessionId: string;
  readonly attempt: number;
  readonly signal?: AbortSignal;
}

export interface StepFaults {
  loseCompletion?(step: StepAttempt): boolean;
  failWrite?(step: StepAttempt, chunk: Uint8Array): boolean;
  retrying?(step: StepAttempt): Promise<void>;
  readonly maxRetries?: number;
}

export interface InProcessEntryRun {
  readonly runId: string;
  readonly readable: ReadableStream<Uint8Array>;
  cancel(): Promise<void>;
  flushDeliveries(): Promise<void>;
  waitForTurnStepIdle(): Promise<void>;
  readonly runtime: FencedTestRuntime;
}

export async function startInProcessEntry(
  entry: InitialWorkflowEntryInput,
  options: {
    readonly callbackBaseUrl?: string;
    readonly stepFaults?: StepFaults;
    readonly workflows?: readonly WorkflowBody[];
  } = {},
): Promise<InProcessEntryRun> {
  const runtime = createFencedTestRuntime(
    { compiledArtifactsSource: createBundledRuntimeCompiledArtifactsSource() },
    { callbackBaseUrl: options.callbackBaseUrl ?? IN_PROCESS_CALLBACK_BASE_URL },
  );
  for (const { body, workflowId } of options.workflows ?? []) {
    runtime.registerWorkflow(workflowId, body);
  }
  const { ownerDeploymentId: _, ...initial } = entry;
  try {
    const { sessionId } = await runtime.startEntry(initial);
    return {
      cancel: () => runtime.dispose(),
      flushDeliveries: () => runtime.idle(),
      readable: sessionLineStore(sessionId).readable(sessionId),
      runId: sessionId,
      runtime,
      waitForTurnStepIdle: () => runtime.idle(),
    };
  } catch (error) {
    await runtime.dispose().catch(() => {});
    throw error;
  }
}

export interface HostOptionalMethods {
  restart(options?: { readonly beforeStart?: () => Promise<void> }): Promise<void>;
  storedWaits(): Promise<StoredWait[]>;
  runStatus(runId: string): Promise<string>;
  runSpecVersion(runId: string): Promise<number | undefined>;
  rewriteRunAttributes(runId: string, patch: Record<string, string | undefined>): Promise<void>;
}

export interface HostCapabilities {
  readonly retries: boolean;
  readonly durable: boolean;
  readonly moves: boolean;
  readonly externalCancel: boolean;
  readonly stamps: boolean;
  readonly restart: boolean;
  readonly storedWaits: boolean;
  readonly runStatus: boolean;
  readonly runSpecVersion: boolean;
  readonly rewriteRunAttributes: boolean;
}

export interface CompletingStep {
  readonly name: string;
  readonly runId: string;
}

export interface StepFaultPlan {
  loseCompletion?(step: CompletingStep): boolean;
  readonly failFirstWrites?: number;
}

export interface HostSetup {
  readonly workflows?: readonly WorkflowBody[];
  readonly faults?: StepFaultPlan;
  readonly specVersion?: string;
}

export interface HostUnderTest extends Partial<HostOptionalMethods> {
  readonly name: TestHostKind;
  readonly runtime: Runtime;
  readonly capabilities: HostCapabilities;
  settled(): Promise<void>;
  failedWrites(): number;
  workflowRunsStarted(): Promise<number>;
  cancelRunOutsideEve(sessionId: string): Promise<void>;
  dispose(): Promise<void>;
}

export interface SessionHostKind {
  readonly capabilities: HostCapabilities;
  readonly dispatchStep?: string;
  make(setup?: HostSetup): Promise<HostUnderTest>;
}

const IN_PROCESS_CAPABILITIES: HostCapabilities = {
  durable: false,
  externalCancel: false,
  moves: false,
  restart: false,
  retries: false,
  rewriteRunAttributes: false,
  runSpecVersion: false,
  runStatus: false,
  stamps: false,
  storedWaits: false,
};

export const inProcessHost: SessionHostKind = {
  capabilities: IN_PROCESS_CAPABILITIES,
  make: makeInProcessHost,
};

async function makeInProcessHost(setup: HostSetup = {}): Promise<HostUnderTest> {
  const runtime = createFencedTestRuntime(
    { compiledArtifactsSource: createBundledRuntimeCompiledArtifactsSource() },
    { callbackBaseUrl: IN_PROCESS_CALLBACK_BASE_URL },
  );
  let started = 0;
  for (const { body, workflowId } of setup.workflows ?? []) {
    runtime.registerWorkflow(workflowId, (...args: never[]) => {
      started += 1;
      return (body as (...args: never[]) => unknown)(...args);
    });
  }
  return {
    cancelRunOutsideEve: async () => {
      throw new Error("An in-process session has no run to cancel outside eve.");
    },
    capabilities: IN_PROCESS_CAPABILITIES,
    dispose: () => runtime.dispose(),
    failedWrites: () => 0,
    name: "in-process",
    runtime,
    settled: () => runtime.idle(),
    workflowRunsStarted: async () => started,
  };
}
