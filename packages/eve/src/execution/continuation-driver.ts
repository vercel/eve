import type { SessionStore, StepRuntime } from "#execution/step-session.js";
import type { HarnessToolDefinition } from "#harness/execute-tool.js";
import { batchContinuations } from "#harness/session-machine/view.js";
import type { ContinuationTransitionHooks } from "#harness/session-machine/transitions.js";
import type { StepCoordinates, StepResult } from "#harness/types.js";
import type { ContinuationSummary, ToolContinuation } from "#kernel/continuation.js";

export interface ContinuationStartInput {
  readonly callId: string;
  readonly definition: HarnessToolDefinition | undefined;
  readonly event: StepCoordinates;
  readonly excludedTools?: readonly string[];
  readonly input: unknown;
  readonly toolName: string;
}

export interface ContinuationDriver extends ContinuationTransitionHooks {
  readonly kind: string;
  start?(input: ContinuationStartInput): ToolContinuation | undefined;
  inspect(
    runtime: StepRuntime,
    store: SessionStore,
    activeTurnId: string | undefined,
  ): readonly ContinuationSummary[];
  resume(runtime: StepRuntime, store: SessionStore, callId: string): Promise<StepResult>;
  cancel(runtime: StepRuntime, store: SessionStore, callId: string): Promise<void>;
}

export function startContinuation(
  drivers: readonly ContinuationDriver[] | undefined,
  input: ContinuationStartInput,
): ToolContinuation | undefined {
  if (drivers === undefined) return undefined;
  for (const driver of drivers) {
    const started = driver.start?.(input);
    if (started !== undefined) return started;
  }
  return undefined;
}

export function inspectContinuations(
  runtime: StepRuntime,
  store: SessionStore,
  activeTurnId: string | undefined,
): readonly ContinuationSummary[] {
  const drivers = runtime.config.continuations ?? [];
  const ownedKinds = new Set(drivers.map((driver) => driver.kind));
  const seenCallIds = new Set<string>();
  return [
    ...drivers.flatMap((driver) => driver.inspect(runtime, store, activeTurnId)),
    ...batchContinuations(store.view().turn.batches)
      .filter((entry) => !ownedKinds.has(entry.kind))
      .map(({ callId, kind, onSteer, version, waiting }) => ({
        callId,
        kind,
        onSteer,
        version,
        ...(waiting !== undefined && { waiting }),
      })),
  ].filter((entry) => {
    if (seenCallIds.has(entry.callId)) return false;
    seenCallIds.add(entry.callId);
    return true;
  });
}
