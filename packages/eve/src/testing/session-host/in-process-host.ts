import type { Runtime } from "#channel/types.js";
import { memory } from "#embed/core-session.js";
import {
  createBundledRuntimeCompiledArtifactsSource,
  resolveSessionAgentFromSource,
} from "#execution/session/runtime-artifacts-source.js";
import { registerCodeWorkflow } from "#execution/tools/workflow/code-workflows.js";
import { createEmbeddedRuntime } from "#hosts/runtime/channel-route.js";
import { storage as storageStrategy } from "#hosts/runtime/fenced-strategy.js";
import { getRuntimeBackend } from "#hosts/runtime/internal.js";
import { createServerAgent } from "#hosts/runtime/server-runtime.js";
import { isDefinedModel } from "#models/definition.js";
import { resolveRuntimeModelReference } from "#models/resolve-model.js";
import type { StoredWait } from "#testing/local-world-database.js";
import type { TestHostKind } from "#testing/test-host-kind.js";
import type { WorkflowBody } from "#tools/workflow-body.js";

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
  let started = 0;
  for (const { body, workflowId } of setup.workflows ?? []) {
    registerCodeWorkflow(workflowId, (...args: never[]) => {
      started += 1;
      return (body as (...args: never[]) => unknown)(...args);
    });
  }
  const storage = memory();
  const agent = await resolveSessionAgentFromSource({
    compiledArtifactsSource: createBundledRuntimeCompiledArtifactsSource(),
  });
  const embedded = createServerAgent(
    agent.config!,
    {
      callbackBaseUrl: "http://session-host.in-process",
      resolveModel: async (id) => {
        const resolved = await (agent.resolveModel ?? resolveRuntimeModelReference)({ id });
        return isDefinedModel(resolved) ? resolved.id : resolved;
      },
      storage: storageStrategy(storage),
    },
    { workflowRuns: true },
  );
  const backend = getRuntimeBackend(embedded);
  const runtime = createEmbeddedRuntime(embedded);
  return {
    cancelRunOutsideEve: async () => {
      throw new Error("An in-process session has no run to cancel outside eve.");
    },
    capabilities: IN_PROCESS_CAPABILITIES,
    async dispose() {
      await embedded.close();
    },
    failedWrites: () => 0,
    name: "in-process",
    runtime,
    async settled() {
      for (let i = 0; i < 400; i += 1) {
        const keys = await storage.list("session:");
        const ids = keys.map((key) => key.slice("session:".length));
        const records = await Promise.all(ids.map((id) => backend.readRecord(id)));
        const busy = records.some(
          (record) =>
            record !== undefined &&
            (record.ownerId !== undefined ||
              record.hasRunnableWork === true ||
              record.pendingInputs.length > 0),
        );
        if (!busy) return;
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      throw new Error("In-process session host did not settle within 4000ms.");
    },
    workflowRunsStarted: async () => started,
  };
}
