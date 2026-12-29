import type { RunInput, Runtime, SessionAuthContext, SessionParent } from "#channel/types.js";
import { dehydrateStepArguments, hydrateStepArguments } from "@workflow/core/serialization";
import type { WorkflowEntryInput } from "#execution/session/entry-input.js";
import type { DeliveryScheduler } from "#hosts/local/actor.js";
import { createLocalRuntime, type LocalRuntime, type StepHost } from "#hosts/local/runtime.js";
import { createBundledRuntimeCompiledArtifactsSource } from "#execution/session/runtime-artifacts-source.js";
import type { AgentSessionRuntimeOverrides } from "#shared/agent-definition.js";
import type { SessionCapabilities } from "#shared/session-types.js";
import type { StoredWait } from "#testing/local-world-database.js";
import type { TestHostKind } from "#testing/test-host-kind.js";
import type { WorkflowBody } from "#tools/workflow-body.js";

const IN_PROCESS_CALLBACK_BASE_URL = "http://session-host.in-process";
const IN_PROCESS_RUN_ID = "in-process";

const nextMacrotask = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

export function batchedDeliveries(): DeliveryScheduler {
  const arrivals: (() => Promise<void> | undefined)[] = [];
  let flushing: Promise<void> | undefined;
  const flush = async (): Promise<void> => {
    await nextMacrotask();
    while (arrivals.length > 0) {
      const pulled = arrivals.shift()!();
      if (pulled !== undefined) await Promise.race([pulled, nextMacrotask()]);
    }
    flushing = undefined;
  };
  return {
    arrive(land) {
      arrivals.push(land);
      flushing ??= flush();
    },
    async heard() {
      await nextMacrotask();
      while (flushing !== undefined) await flushing;
    },
  };
}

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

async function crossWorkflowStepBoundary<T>(value: T): Promise<T> {
  const carried = await dehydrateStepArguments(value, IN_PROCESS_RUN_ID, undefined);
  return (await hydrateStepArguments(carried, IN_PROCESS_RUN_ID, undefined)) as T;
}

export function workflowStepHost(
  options: {
    readonly deliveries?: "immediate" | "batched";
    readonly stepFaults?: StepFaults;
  } = {},
): StepHost {
  return {
    cross: crossWorkflowStepBoundary,
    attempt: () => undefined,
    ...(options.deliveries !== "immediate" && { deliveries: batchedDeliveries() }),
  };
}

export interface InProcessEntryRun {
  readonly runId: string;
  readonly readable: ReadableStream<Uint8Array>;
  cancel(): Promise<void>;
  flushDeliveries(): Promise<void>;
  waitForTurnStepIdle(): Promise<void>;
  readonly runtime: LocalRuntime;
}

export async function startInProcessEntry(
  entry: WorkflowEntryInput,
  options: {
    readonly callbackBaseUrl?: string;
    readonly stepFaults?: StepFaults;
    readonly workflows?: readonly WorkflowBody[];
  } = {},
): Promise<InProcessEntryRun> {
  const deliveries = batchedDeliveries();
  const stepHost: StepHost = {
    ...workflowStepHost({ deliveries: "immediate" }),
    deliveries,
  };
  const serialized = entry.serializedContext ?? {};
  const channel = serialized["eve.channel"] as
    | { readonly kind?: string; readonly state?: Record<string, unknown> }
    | undefined;
  const channelKind = channel?.kind ?? "http";
  const channelName = channelKind.startsWith("channel:")
    ? channelKind.slice("channel:".length)
    : undefined;
  const overrides = serialized["eve.agentSessionRuntimeOverrides"] as
    | AgentSessionRuntimeOverrides
    | undefined;
  const capabilities = serialized["eve.capabilities"] as SessionCapabilities | undefined;
  const continuationToken = serialized["eve.continuationToken"] as string | undefined;
  const parent = serialized["eve.parentSession"] as SessionParent | undefined;
  const auth = (serialized["eve.auth"] as SessionAuthContext | null | undefined) ?? null;
  const delivery = serialized["eve.channelDelivery"] as RunInput["delivery"];
  const runtime = createLocalRuntime(
    {
      ...(overrides !== undefined && { agentSessionRuntimeOverrides: overrides }),
      compiledArtifactsSource: createBundledRuntimeCompiledArtifactsSource(),
    },
    {
      callbackBaseUrl: options.callbackBaseUrl ?? IN_PROCESS_CALLBACK_BASE_URL,
      stepHost,
    },
  );
  for (const { body, workflowId } of options.workflows ?? [])
    runtime.registerWorkflow(workflowId, body);
  const handle = await runtime.createSession({
    adapter: {
      kind: channelKind,
      ...(channel?.state !== undefined && { state: channel.state }),
    },
    auth,
    ...(capabilities !== undefined && { capabilities }),
    ...(channelName !== undefined && { channelName }),
    ...(entry.continuationConflictCommand !== undefined && {
      continuationConflictCommand: entry.continuationConflictCommand,
    }),
    ...(continuationToken !== undefined && { continuationToken }),
    ...(delivery !== undefined && { delivery }),
    ...(entry.idempotencyKey !== undefined && { idempotencyKey: entry.idempotencyKey }),
    input: entry.input,
    ...(parent !== undefined && { parent }),
  });
  const { sessionId } = handle;
  const encoder = new TextEncoder();
  const lineStream = await runtime.getLineStream(sessionId, { follow: true });
  const readable = lineStream.pipeThrough(
    new TransformStream<unknown, Uint8Array>({
      transform(line, controller) {
        controller.enqueue(encoder.encode(`${JSON.stringify(line)}\n`));
      },
    }),
  );
  return {
    runId: sessionId,
    readable,
    cancel: () => runtime.dispose(),
    flushDeliveries: () => deliveries.heard(),
    waitForTurnStepIdle: () => runtime.settled(sessionId),
    runtime,
  };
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
  externalCancel: false,
  durable: false,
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
  const runtime = createLocalRuntime(
    { compiledArtifactsSource: createBundledRuntimeCompiledArtifactsSource() },
    {
      callbackBaseUrl: IN_PROCESS_CALLBACK_BASE_URL,
      stepHost: workflowStepHost(),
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
    failedWrites: () => 0,
    workflowRunsStarted: async () => started,
    cancelRunOutsideEve: async () => {
      throw new Error("An in-process session has no run to cancel outside eve.");
    },
    dispose: () => runtime.dispose(),
  };
}
