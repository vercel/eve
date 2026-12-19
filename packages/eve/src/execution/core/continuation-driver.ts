import type { ToolResultPart } from "ai";

import type { HarnessStack } from "#definitions/harness/stack.js";
import type { SessionStore, StepRuntime } from "#execution/core/step-session.js";
import { registrations } from "#execution/core/tool-registration.js";
import type { HarnessToolDefinition } from "#harness/execute-tool.js";
import {
  endContinuation,
  saveContinuations,
  settle,
  withdrawInteractions,
  type ContinuationTransitionHooks,
} from "#harness/session-machine/transitions.js";
import { batchContinuations } from "#harness/session-machine/view.js";
import type { StepCoordinates, StepResult } from "#harness/types.js";
import type { ContinuationSummary, ToolContinuation } from "#kernel/continuation.js";
import type { RuntimeActionResult } from "#shared/runtime-action-types.js";
import type { TokenUsage } from "#shared/token-usage.js";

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
  readonly hitl?: import("#execution/core/hitl-handlers.js").HitlExecutionHandlers;
  start?(input: ContinuationStartInput): ToolContinuation | undefined;
  inspect(
    runtime: StepRuntime,
    store: SessionStore,
    activeTurnId: string | undefined,
  ): readonly ContinuationSummary[];
  resume(runtime: StepRuntime, store: SessionStore, callId: string): Promise<StepResult>;
  cancel(runtime: StepRuntime, store: SessionStore, callId: string): Promise<void>;
}

export type StackContinuationBuilder = (
  continuations: readonly ContinuationDriver[] | undefined,
  harness: HarnessStack,
  now?: () => number,
) => readonly ContinuationDriver[] | undefined;

export function withAttachedStackContinuations(
  continuations: readonly ContinuationDriver[] | undefined,
  harness: HarnessStack,
  now?: () => number,
): readonly ContinuationDriver[] | undefined {
  let result = continuations;
  let seen: Set<StackContinuationBuilder> | undefined;
  const applyBuilder = (builder: StackContinuationBuilder | undefined) => {
    if (builder === undefined || seen?.has(builder)) return;
    (seen ??= new Set()).add(builder);
    result = builder(result, harness, now);
  };
  for (const layer of harness.layers) applyBuilder(layer.continuationBuilder);
  for (const { registration } of registrations(harness)) {
    if (registration.kind !== "route") applyBuilder(registration.build);
  }
  return result;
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

export function findContinuation(
  store: SessionStore,
  callId: string,
  kind: string,
): ToolContinuation | undefined {
  return (store.view().turn.continuations ?? []).find(
    (entry) => entry.callId === callId && entry.kind === kind,
  );
}

export function continuationsOfKind(store: SessionStore, kind: string): ContinuationSummary[] {
  return (store.view().turn.continuations ?? []).flatMap(({ state: _state, ...summary }) =>
    summary.kind === kind ? [summary] : [],
  );
}

export async function replaceContinuation(
  store: SessionStore,
  updated: ToolContinuation,
): Promise<void> {
  await store.apply(
    saveContinuations(
      store.view(),
      (store.view().turn.continuations ?? []).map((entry) =>
        entry.callId === updated.callId ? updated : entry,
      ),
    ),
  );
}

export async function cancelOwnedBatchDescendants(
  runtime: StepRuntime,
  store: SessionStore,
  callId: string,
  reason: string,
): Promise<void> {
  for (const batch of store.view().turn.batches.filter((b) => b.owner === callId)) {
    for (const [childId, { phase }] of Object.entries(batch.work)) {
      if (phase.kind === "settled") continue;
      const driver =
        phase.kind === "running_driver"
          ? runtime.config.continuations?.find((e) => e.kind === phase.driver.kind)
          : undefined;
      if (driver !== undefined) {
        await driver.cancel(runtime, store, childId);
      } else {
        const ids = Object.values(store.view().projection.view.interactions)
          .filter(
            (row) =>
              row.status === "open" && "callId" in row.subject && row.subject.callId === childId,
          )
          .map((row) => row.interactionId);
        await store.apply(withdrawInteractions(store.view(), ids, reason));
      }
    }
  }
}

export async function settleContinuationCall(
  runtime: StepRuntime,
  store: SessionStore,
  callId: string,
  toolName: string | undefined,
  output: ToolResultPart["output"],
  usage?: TokenUsage,
  result?: RuntimeActionResult,
): Promise<void> {
  await store.apply(endContinuation(store.view(), callId));
  if (toolName === undefined) return;
  const part: ToolResultPart = { output, toolCallId: callId, toolName, type: "tool-result" };
  await store.apply(
    settle(
      store.view(),
      {
        results: [
          {
            part,
            ...(result !== undefined && { result }),
            ...(usage !== undefined && { usage }),
          },
        ],
      },
      runtime.config.continuations,
    ),
  );
}
