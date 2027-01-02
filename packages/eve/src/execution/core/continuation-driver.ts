import type { ToolResultPart } from "ai";

import { ContextKey } from "#context/key.js";
import {
  continuationsOfKind,
  findContinuation,
  hasQueuedTurnInput,
  inspectContinuations,
  parkSession,
  replaceContinuation,
  waitOf,
  workingTaskIdsOf,
  type ContinuationDriver,
  type ContinuationStartInput,
  type InlineStartResult,
  type SessionStore,
  type StepRuntime,
} from "#execution/core/step-wait.js";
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
  settle,
  withdrawInteractions,
} from "#harness/session-machine/transitions.js";
import { detachedTreeContinuations, hasForegroundBatches } from "#harness/session-machine/view.js";
import { isObject } from "#shared/guards.js";
import type { StepResult } from "#harness/types.js";
import { nextTaskHold } from "#kernel/session-state.js";
import { earliestWakeAt, type ContinuationWakePayload } from "#kernel/continuation.js";
import { activeTurnIdOf } from "#protocol/session-projection.js";
import type { JsonValue } from "#shared/json.js";
import type { RuntimeActionResult } from "#shared/runtime-action-types.js";
import type { TokenUsage } from "#shared/token-usage.js";

export const ContinuationWakesKey = /*#__PURE__*/ new ContextKey<ContinuationWakePayload[]>(
  "eve.continuationWakes",
  { persistence: "virtual" },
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

export {
  continuationsOfKind,
  findContinuation,
  inspectContinuations,
  replaceContinuation,
  type ContinuationDriver,
  type ContinuationStartInput,
  type InlineStartResult,
};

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
  options?: {
    readonly endsTurn?: true;
    readonly keepContinuation?: true;
    readonly usageByModel?: import("#shared/token-usage.js").UsageByModel;
  },
): Promise<void> {
  if (options?.keepContinuation !== true) {
    await store.apply(endContinuation(store.view(), callId));
  }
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
            ...(options?.usageByModel !== undefined && { usageByModel: options.usageByModel }),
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
  options?: Parameters<typeof settleContinuationCall>[7],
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
  await settleContinuationCall(runtime, store, callId, toolName, out, usage, fact, options);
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
  if (wait.kind === "runnable" && (wait.continuation !== undefined || hasQueuedTurnInput(view))) {
    return { outcome: { kind: "continue" }, session: store.session() };
  }
  const treeWake = earliestWakeAt(detachedTreeContinuations(view.turn));
  const waitWake = wait.kind === "waiting" ? wait.wakeAt : undefined;
  const due = [wakeAt, treeWake, waitWake].filter((at) => at !== undefined);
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
