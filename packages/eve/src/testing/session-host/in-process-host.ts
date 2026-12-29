import type { RunInput, Runtime, SessionAuthContext, SessionParent } from "#channel/types.js";
import { dehydrateStepArguments, hydrateStepArguments } from "@workflow/core/serialization";
import { forgetSessionLive } from "#definitions/cached-slot.js";
import type { WorkflowEntryInput } from "#execution/session/entry-input.js";
import type { DeliveryScheduler } from "#hosts/local/actor.js";
import { createLocalRuntime, type LocalRuntime, type StepHost } from "#hosts/local/runtime.js";
import { createBundledRuntimeCompiledArtifactsSource } from "#execution/session/runtime-artifacts-source.js";
import type { AgentSessionRuntimeOverrides } from "#shared/agent-definition.js";
import { NonRetryableError } from "#shared/run-errors.js";
import type { SessionCapabilities } from "#shared/session-types.js";
import type { StoredWait } from "#testing/local-world-database.js";
import type { TestHostKind } from "#testing/test-host-kind.js";
import type { WorkflowBody } from "#tools/workflow-body.js";

const DEFAULT_MAX_RETRIES = 3;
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

interface StepAttempts {
  current(): number | undefined;
  run<I, T>(
    step: Omit<StepAttempt, "attempt">,
    prepare: (attempt: StepAttempt) => Promise<I>,
    enter: (input: I) => Promise<T>,
  ): Promise<T>;
  writable(step: StepAttempt, stream: WritableStream<Uint8Array>): WritableStream<Uint8Array>;
}

function createStepAttempts(faults?: StepFaults): StepAttempts {
  let entering: number | undefined;
  const enter = <T>(attempt: number, step: () => Promise<T>): Promise<T> => {
    entering = attempt;
    try {
      return step();
    } finally {
      entering = undefined;
    }
  };
  if (faults === undefined) {
    return {
      current: () => entering,
      async run(step, prepare, body) {
        const input = await prepare({ ...step, attempt: 1 });
        return await enter(1, () => body(input));
      },
      writable: (_step, stream) => stream,
    };
  }
  const maxRetries = faults.maxRetries ?? DEFAULT_MAX_RETRIES;
  const retries = `${maxRetries} ${maxRetries === 1 ? "retry" : "retries"}`;
  const withWriter = async (
    stream: WritableStream<Uint8Array>,
    use: (writer: WritableStreamDefaultWriter<Uint8Array>) => Promise<void>,
  ) => {
    const writer = stream.getWriter();
    try {
      await use(writer);
    } finally {
      writer.releaseLock();
    }
  };
  return {
    current: () => entering,
    async run(step, prepare, body) {
      for (let attempt = 1; ; attempt++) {
        if (attempt > maxRetries + 1)
          throw new NonRetryableError(`Step "${step.name}" exceeded max retries (${retries})`);
        const attempted = { ...step, attempt };
        let result: Awaited<ReturnType<typeof body>>;
        try {
          const input = await prepare(attempted);
          result = await enter(attempt, () => body(input));
        } catch (error) {
          const fatal =
            error instanceof Error &&
            error.name === "FatalError" &&
            (error as { readonly fatal?: unknown }).fatal === true;
          if (fatal) throw error;
          if (attempt > maxRetries) {
            const msg = error instanceof Error ? error.message : String(error);
            throw new NonRetryableError(`Step "${step.name}" failed after ${retries}: ${msg}`, {
              cause: error,
            });
          }
          forgetSessionLive(step.sessionId);
          await faults.retrying?.({ ...attempted, attempt: attempt + 1 });
          continue;
        }
        if (faults.loseCompletion?.(attempted) !== true) return result;
        forgetSessionLive(step.sessionId);
      }
    },
    writable: (step, stream) =>
      step.attempt === 1 && faults.failWrite === undefined
        ? stream
        : new WritableStream<Uint8Array>({
            write: async (chunk) => {
              if (faults.failWrite?.(step, chunk) === true)
                throw new Error("The session stream is unavailable");
              await withWriter(stream, (w) => w.write(chunk));
            },
            close: () => withWriter(stream, (w) => w.close()),
          }),
  };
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
  const attempts = createStepAttempts(options.stepFaults);
  return {
    cross: crossWorkflowStepBoundary,
    attempt: attempts.current,
    run: async (step, input, sessionWritable, body) =>
      await crossWorkflowStepBoundary(
        await attempts.run(
          step,
          async (attempt) => ({
            input: await crossWorkflowStepBoundary(input),
            writable: attempts.writable(attempt, sessionWritable),
          }),
          ({ input: crossed, writable }) => body(crossed, writable),
        ),
      ),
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
  const baseStepHost = workflowStepHost({
    deliveries: "immediate",
    ...(options.stepFaults !== undefined && { stepFaults: options.stepFaults }),
  });
  let sessionId = "";
  let inFlightTurnSteps = 0;
  const turnIdleWaiters = new Set<() => void>();
  const stepHost: StepHost = {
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
            for (const wake of turnIdleWaiters) {
              turnIdleWaiters.delete(wake);
              wake();
            }
          }
        }
      }
    },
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
  sessionId = handle.sessionId;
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
    waitForTurnStepIdle: () =>
      inFlightTurnSteps === 0
        ? Promise.resolve()
        : new Promise<void>((resolve) => {
            turnIdleWaiters.add(resolve);
          }),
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
  retries: true,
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
  const failed = { writes: 0 };
  const runtime = createLocalRuntime(
    { compiledArtifactsSource: createBundledRuntimeCompiledArtifactsSource() },
    {
      callbackBaseUrl: IN_PROCESS_CALLBACK_BASE_URL,
      stepHost: workflowStepHost(
        setup.faults === undefined ? {} : { stepFaults: inProcessFaults(setup.faults, failed) },
      ),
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
    cancelRunOutsideEve: async () => {
      throw new Error("An in-process session has no run to cancel outside eve.");
    },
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
