import type { Runtime } from "#channel/types.js";
import { createBundledRuntimeCompiledArtifactsSource } from "#runtime/compiled-artifacts-source.js";
import type { StoredWait } from "#testing/local-world-database.js";
import { createTestInProcessRuntime } from "#testing/workflow-emulator/runtime.js";
import {
  createFaultedStepAttempts,
  type StepFaults,
} from "#testing/workflow-emulator/step-faults.js";
import type { WorkflowBody } from "#tools/workflow-body.js";

export type HostName = "workflow" | "in-process";

export interface HostCapabilities {
  readonly retries: boolean;
  readonly durable: boolean;
  readonly moves: boolean;
  readonly externalCancel: boolean;
  readonly stamps: boolean;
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

export interface HostUnderTest {
  readonly name: HostName;
  readonly runtime: Runtime;
  readonly capabilities: HostCapabilities;
  settled(): Promise<void>;
  failedWrites(): number;
  workflowRunsStarted(): Promise<number>;
  restart?(options?: { readonly beforeStart?: () => Promise<void> }): Promise<void>;
  cancelRunOutsideEve?(sessionId: string): Promise<void>;
  storedWaits?(): Promise<StoredWait[]>;
  runStatus?(runId: string): Promise<string>;
  runSpecVersion?(runId: string): Promise<number | undefined>;
  rewriteRunAttributes?(runId: string, patch: Record<string, string | undefined>): Promise<void>;
  dispose(): Promise<void>;
}

export interface SessionHostKind {
  readonly capabilities: HostCapabilities;
  readonly dispatchStep?: string;
  make(setup?: HostSetup): Promise<HostUnderTest>;
}

const IN_PROCESS_CALLBACK_BASE_URL = "http://session-host.in-process";

const IN_PROCESS_CAPABILITIES: HostCapabilities = {
  externalCancel: false,
  durable: false,
  moves: false,
  retries: true,
  stamps: false,
};

export const inProcessHost: SessionHostKind = {
  capabilities: IN_PROCESS_CAPABILITIES,
  make: makeInProcessHost,
};

async function makeInProcessHost(setup: HostSetup = {}): Promise<HostUnderTest> {
  const failed = { writes: 0 };
  const runtime = createTestInProcessRuntime(
    { compiledArtifactsSource: createBundledRuntimeCompiledArtifactsSource() },
    {
      callbackBaseUrl: IN_PROCESS_CALLBACK_BASE_URL,
      ...(setup.faults !== undefined && {
        stepAttempts: createFaultedStepAttempts(inProcessFaults(setup.faults, failed)),
      }),
    },
  );
  let started = 0;
  for (const { body, workflowId } of setup.workflows ?? []) {
    runtime.registerWorkflow(workflowId, (...args: never[]) => {
      started += 1;
      return (body as (...args: never[]) => unknown)(...args);
    });
  }
  return {
    name: "in-process",
    runtime,
    capabilities: IN_PROCESS_CAPABILITIES,
    settled: () => runtime.idle(),
    failedWrites: () => failed.writes,
    workflowRunsStarted: async () => started,
    dispose: () => runtime.dispose(),
  };
}

function inProcessFaults(plan: StepFaultPlan, failed: { writes: number }): StepFaults {
  let failingWrites = plan.failFirstWrites ?? 0;
  const written = new WeakSet<object>();
  return {
    loseCompletion: (step) =>
      plan.loseCompletion?.({ name: step.name, runId: step.sessionId }) === true,
    failWrite(step) {
      const first = !written.has(step);
      written.add(step);
      if (!first || failingWrites === 0) return false;
      failingWrites -= 1;
      failed.writes += 1;
      return true;
    },
  };
}
