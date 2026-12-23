import type { ToolResultPart } from "ai";

import { ContextKey } from "#context/key.js";
import {
  hasQueuedTurnInput,
  nowOf,
  parkSession,
  waitOf,
  workingTaskIdsOf,
  type SessionStore,
  type StepRuntime,
} from "#execution/core/step-session.js";
import type { SettledTaskWaitEntry } from "#execution/core/tool-registration.js";
import { renderModelOutputText, renderTaskResults } from "#execution/tasks/render.js";
import {
  projectToolSettlement,
  toolOutputScope,
} from "#execution/tool-port/project-tool-output.js";
import type { HarnessToolDefinition } from "#harness/execute-tool.js";
import { queueInput } from "#harness/hitl/index.js";
import {
  anchorToTurn,
  createFrameworkUserMessage,
  frameworkMessageKindForStepInput,
  markFrameworkStepInput,
} from "#harness/messages.js";
import { interruptCalls } from "#harness/session-machine/calls.js";
import { changeHistory } from "#harness/session-machine/history.js";
import {
  endContinuation,
  saveContinuations,
  settle,
  withdrawInteractions,
  type ContinuationTransitionHooks,
} from "#harness/session-machine/transitions.js";
import {
  detachedOwnerOfCall,
  detachedTreeContinuations,
  hasForegroundBatches,
  ownOpenRequestIds,
} from "#harness/session-machine/view.js";
import { isObject } from "#shared/guards.js";
import type { StepCoordinates, StepResult } from "#harness/types.js";
import { nextTaskHold } from "#kernel/session-state.js";
import { earliestInteractionDeadline } from "#kernel/wait.js";
import {
  earliestWakeAt,
  type ContinuationSummary,
  type ContinuationWakePayload,
  type ToolContinuation,
} from "#kernel/continuation.js";
import type { ClearedBy } from "#protocol/session-events/families/call-types.js";
import { activeTurnIdOf } from "#protocol/session-projection.js";
import type { ToolDirectory } from "#shared/harness-definition.js";
import type { HistoryMessage } from "#shared/history-message.js";
import type { JsonValue } from "#shared/json.js";
import type { RuntimeActionResult } from "#shared/runtime-action-types.js";
import type { SessionAuthContext } from "#shared/session-types.js";
import type { TokenUsage } from "#shared/token-usage.js";

export const ContinuationWakesKey = /*#__PURE__*/ new ContextKey<ContinuationWakePayload[]>(
  "eve.continuationWakes",
);

export function peekContinuationWakes(
  runtime: Pick<StepRuntime, "ctx">,
): readonly ContinuationWakePayload[] {
  return runtime.ctx?.get(ContinuationWakesKey) ?? [];
}

export function consumeContinuationWakes(
  runtime: Pick<StepRuntime, "ctx">,
  predicate: (wake: ContinuationWakePayload) => boolean,
): ContinuationWakePayload[] {
  const queue = runtime.ctx?.get(ContinuationWakesKey);
  if (!queue?.length) return [];
  const taken: ContinuationWakePayload[] = [];
  const kept: ContinuationWakePayload[] = [];
  for (const wake of queue) {
    if (predicate(wake)) taken.push(wake);
    else kept.push(wake);
  }
  if (taken.length > 0) queue.splice(0, queue.length, ...kept);
  return taken;
}

export interface ContinuationStartInput {
  readonly callId: string;
  readonly clearedBy?: ClearedBy;
  readonly ctx?: import("#context/container.js").AlsContext;
  readonly definition: HarnessToolDefinition | undefined;
  readonly detached?: readonly ToolContinuation[];
  readonly event: StepCoordinates;
  readonly excludedTools?: readonly string[];
  readonly input: unknown;
  readonly programCall?: boolean;
  readonly toolName: string;
}

export type InlineStartResult =
  | { readonly kind: "done"; readonly isError?: true; readonly output: JsonValue }
  | { readonly kind: "continuation"; readonly continuation: ToolContinuation }
  | {
      readonly kind: "detach";
      readonly continuation: ToolContinuation;
      readonly receipt: string;
    };

export interface ContinuationDriver extends ContinuationTransitionHooks {
  readonly kind: string;
  readonly hitl?: import("#execution/core/hitl-handlers.js").HitlExecutionHandlers;
  start?(input: ContinuationStartInput): ToolContinuation | undefined;
  startInline?(
    continuation: ToolContinuation,
    definition: HarnessToolDefinition,
    options: {
      readonly abortSignal?: AbortSignal;
      readonly ctx?: import("#context/container.js").AlsContext;
      readonly messages?: readonly HistoryMessage[];
      readonly onProgress?: (partial: unknown) => Promise<void> | void;
      readonly responder?: SessionAuthContext;
      readonly toolDirectory?: ToolDirectory;
      readonly yieldSignal?: AbortSignal;
    },
  ): Promise<InlineStartResult | undefined> | InlineStartResult | undefined;
  cancelInline?(
    continuation: ToolContinuation,
    definition: HarnessToolDefinition,
    options: {
      readonly ctx?: import("#context/container.js").AlsContext;
      readonly toolDirectory?: ToolDirectory;
    },
  ): Promise<void> | void;
  inspect(
    runtime: StepRuntime,
    store: SessionStore,
    activeTurnId: string | undefined,
  ): readonly ContinuationSummary[];
  resume(runtime: StepRuntime, store: SessionStore, callId: string): Promise<StepResult>;
  cancel(runtime: StepRuntime, store: SessionStore, callId: string): Promise<void>;
  detach?(runtime: StepRuntime, store: SessionStore, callId: string): Promise<void>;
  terminate?(runtime: StepRuntime, store: SessionStore, callId: string): Promise<boolean>;
}

export function inspectContinuations(
  runtime: StepRuntime,
  store: SessionStore,
  activeTurnId: string | undefined,
): readonly ContinuationSummary[] {
  const drivers = runtime.config.continuations ?? [];
  const ownedKinds = new Set(drivers.map((driver) => driver.kind));
  const seenCallIds = new Set<string>();
  const detachedOwned = detachedOwnerOfCall(store.view().turn);
  return [
    ...drivers.flatMap((driver) => driver.inspect(runtime, store, activeTurnId)),
    ...(store.view().turn.continuations ?? [])
      .filter((entry) => !ownedKinds.has(entry.kind))
      .map(({ callId, canBackground, detached, kind, onSteer, startedAtMs, version, waiting }) => ({
        callId,
        ...(canBackground !== undefined && { canBackground }),
        ...(detached && { detached: true as const }),
        kind,
        onSteer,
        ...(startedAtMs !== undefined && { startedAtMs }),
        version,
        ...(waiting !== undefined && { waiting }),
      })),
  ]
    .filter((entry) => {
      if (seenCallIds.has(entry.callId)) return false;
      seenCallIds.add(entry.callId);
      return true;
    })
    .map((entry) =>
      entry.detached !== true && detachedOwned.has(entry.callId)
        ? { ...entry, detached: true as const }
        : entry,
    );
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
        if (ids.length > 0) {
          await store.apply(withdrawInteractions(store.view(), ids, reason));
        }
        const recorded = store.view().projection.view.calls[childId];
        if (recorded !== undefined && recorded.status !== "settled") {
          await store.publish(interruptCalls([childId], reason));
        }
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
  options?: { readonly endsTurn?: true },
): Promise<void> {
  await store.apply(endContinuation(store.view(), callId));
  if (toolName === undefined) return;
  const part: ToolResultPart = { output, toolCallId: callId, toolName, type: "tool-result" };
  await store.apply(
    settle(
      store.view(),
      {
        ...(options?.endsTurn === true && { endsTurn: true as const }),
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

export async function projectContinuationOutput(
  runtime: StepRuntime,
  store: SessionStore,
  callId: string,
  toolName: string | undefined,
  definition: HarnessToolDefinition | undefined,
  output: JsonValue,
  isError: boolean,
): Promise<ToolResultPart["output"]> {
  return await projectToolSettlement({
    callId,
    ctx: runtime.ctx,
    definition,
    isError,
    output,
    projectErrorOutput: true,
    scope:
      toolName && runtime.config?.harness && runtime.hostPorts
        ? toolOutputScope(runtime, store)
        : undefined,
    toolName: toolName ?? callId,
  });
}

export async function settleProjectedContinuationCall(
  runtime: StepRuntime,
  store: SessionStore,
  callId: string,
  toolName: string | undefined,
  definition: HarnessToolDefinition | undefined,
  output: JsonValue,
  isError: boolean,
  usage?: TokenUsage,
): Promise<void> {
  const out = await projectContinuationOutput(
    runtime,
    store,
    callId,
    toolName,
    definition,
    output,
    isError,
  );
  const fact = toolName
    ? {
        callId,
        ...(isError && { isError: true as const }),
        kind: "tool-result" as const,
        output,
        toolName,
      }
    : undefined;
  await settleContinuationCall(runtime, store, callId, toolName, out, usage, fact);
}

export type { SettledTaskWaitEntry };

export function wakeTaskHoldIfActive(store: SessionStore): void {
  const cur = store.session();
  const hold = nextTaskHold.read(cur.state);
  if (hold === undefined || hold.woke === true) return;
  store.setSession({
    ...cur,
    state: nextTaskHold.write(cur.state, { ...hold, woke: true }),
  });
}

export async function wakeTaskWaiterOrDeliverResult(
  store: SessionStore,
  entry?: SettledTaskWaitEntry,
): Promise<void> {
  wakeTaskHoldIfActive(store);
  const waiter = (store.view().turn.continuations ?? []).find(
    (c) =>
      !c.detached &&
      isObject(c.state) &&
      isObject(c.state.pending) &&
      c.state.pending.tasks === true,
  );
  if (waiter !== undefined && isObject(waiter.state) && isObject(waiter.state.pending)) {
    const existing: SettledTaskWaitEntry[] = Array.isArray(waiter.state.pending.settled)
      ? waiter.state.pending.settled.filter(
          (item): item is SettledTaskWaitEntry =>
            isObject(item) &&
            typeof item.id === "string" &&
            typeof item.block === "string" &&
            (item.status === "completed" || item.status === "failed"),
        )
      : [];
    const settled = entry === undefined ? existing : [...existing, entry];
    const { waiting: _w, ...unparked } = waiter;
    await replaceContinuation(store, {
      ...unparked,
      state: {
        ...waiter.state,
        pending: { ...waiter.state.pending, settled },
      },
    });
    return;
  }
  if (entry === undefined) return;
  const view = store.view();
  const activeTurnId = activeTurnIdOf(view.projection);
  const queued = view.turn.queued;
  const queuedHasNonTaskResult =
    queued?.message !== undefined && frameworkMessageKindForStepInput(queued) !== "task.result";
  if (activeTurnId !== undefined || queuedHasNonTaskResult) {
    const msg = createFrameworkUserMessage("task.result", entry.block);
    store.setSession(
      changeHistory(store.session(), {
        append: [activeTurnId === undefined ? msg : anchorToTurn(msg, activeTurnId)],
      }),
    );
    return;
  }
  await store.apply(
    queueInput(view, markFrameworkStepInput({ message: entry.block }, "task.result")),
  );
}

export async function completeDetachedContinuation(
  runtime: StepRuntime,
  store: SessionStore,
  callId: string,
  toolName: string,
  definition: HarnessToolDefinition | undefined,
  val: JsonValue,
  isErr: boolean,
): Promise<void> {
  const existingTaskId =
    store.view().turn.detached?.find((e) => e.callId === callId)?.task?.taskId ?? callId;
  const status = isErr ? ("failed" as const) : ("completed" as const);
  const projected = await projectContinuationOutput(
    runtime,
    store,
    callId,
    toolName,
    definition,
    val,
    isErr,
  );
  const rendered = renderModelOutputText(projected);
  await store.apply(
    endContinuation(store.view(), callId, status, isErr ? { error: rendered } : { output: val }),
  );
  const block = renderTaskResults([
    {
      body: rendered,
      status,
      taskId: existingTaskId,
      tool: toolName,
    },
  ]);
  await wakeTaskWaiterOrDeliverResult(store, { block, id: existingTaskId, status });
}

export function parkDetachedStep(
  rt: StepRuntime,
  store: SessionStore,
  wakeAt?: number,
): StepResult {
  const view = store.view();
  const wait = waitOf(rt, store);
  const interactionWake = earliestInteractionDeadline(
    view.projection.view,
    ownOpenRequestIds(view),
  );
  if (
    wait.kind === "runnable" &&
    (wait.continuation !== undefined ||
      hasQueuedTurnInput(view) ||
      (interactionWake ?? Infinity) <= nowOf(rt))
  ) {
    return { outcome: { kind: "continue" }, session: store.session() };
  }
  const treeWake = earliestWakeAt(detachedTreeContinuations(view.turn));
  const waitWake = wait.kind === "waiting" ? wait.wakeAt : undefined;
  const due = [wakeAt, treeWake, waitWake, interactionWake].filter((at) => at !== undefined);
  const earliest = due.length === 0 ? undefined : Math.min(...due);
  if (!hasForegroundBatches(view.turn)) {
    const held = workingTaskIdsOf(rt, store);
    if (held.length > 0 && nextTaskHold.read(store.session().state) !== undefined) {
      return {
        outcome: {
          kind: "waiting",
          hold: { kind: "tasks", taskIds: held },
          ...(earliest !== undefined && { wakeAt: earliest }),
        },
        session: store.session(),
      };
    }
    return {
      outcome: {
        kind: activeTurnIdOf(view.projection) !== undefined ? "continue" : "idle",
      },
      session: store.session(),
    };
  }
  return parkSession(rt, store, earliest);
}
