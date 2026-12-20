import type { ToolResultPart } from "ai";

import type { HarnessStack } from "#definitions/harness/stack.js";
import type { SessionStore, StepRuntime } from "#execution/core/step-session.js";
import { registrations } from "#execution/core/tool-registration.js";
import { renderModelOutputText, renderTaskResults } from "#execution/tasks/render.js";
import {
  projectAndFinalizeToolOutput,
  toolOutputScope,
} from "#execution/tool-port/project-tool-output.js";
import { asErrorModelOutput, toolCallModelOutput } from "#execution/tool-port/tool-call-io.js";
import type { HarnessToolDefinition } from "#harness/execute-tool.js";
import { queueInput } from "#harness/hitl/index.js";
import {
  anchorToTurn,
  createFrameworkUserMessage,
  frameworkMessageKindForStepInput,
  markFrameworkStepInput,
} from "#harness/messages.js";
import { changeHistory } from "#harness/session-machine/history.js";
import {
  endContinuation,
  saveContinuations,
  settle,
  withdrawInteractions,
  type ContinuationTransitionHooks,
} from "#harness/session-machine/transitions.js";
import { nextTaskHold } from "#kernel/session-state.js";
import { isObject } from "#shared/guards.js";
import type { StepCoordinates, StepResult } from "#harness/types.js";
import type { ContinuationSummary, ToolContinuation } from "#kernel/continuation.js";
import { activeTurnIdOf } from "#protocol/session-projection.js";
import { TASK_WAIT_TOOL_NAME } from "#protocol/task-tools.js";
import type { ToolDirectory } from "#shared/harness-definition.js";
import type { JsonValue } from "#shared/json.js";
import type { RuntimeActionResult } from "#shared/runtime-action-types.js";
import type { TokenUsage } from "#shared/token-usage.js";

export interface ContinuationStartInput {
  readonly callId: string;
  readonly definition: HarnessToolDefinition | undefined;
  readonly detached?: readonly ToolContinuation[];
  readonly event: StepCoordinates;
  readonly excludedTools?: readonly string[];
  readonly hasHostBackgroundTasks?: boolean;
  readonly input: unknown;
  readonly runningTaskIds?: ReadonlySet<string>;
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
      readonly toolDirectory?: ToolDirectory;
    },
  ): Promise<InlineStartResult | undefined> | InlineStartResult | undefined;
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
    ...(store.view().turn.continuations ?? [])
      .filter((entry) => !ownedKinds.has(entry.kind))
      .map(({ callId, detached, kind, onSteer, version, waiting }) => ({
        callId,
        ...(detached && { detached: true as const }),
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

async function projectContinuationOutput(
  runtime: StepRuntime,
  store: SessionStore,
  callId: string,
  toolName: string | undefined,
  definition: HarnessToolDefinition | undefined,
  output: JsonValue,
  isError: boolean,
): Promise<ToolResultPart["output"]> {
  const projected = definition
    ? await toolCallModelOutput(runtime.ctx, definition, output, callId)
    : { type: "json" as const, value: output };
  const raw = isError ? asErrorModelOutput(projected) : projected;
  return !toolName || !runtime.config?.harness || !runtime.hostPorts
    ? raw
    : await projectAndFinalizeToolOutput(toolOutputScope(runtime, store), {
        authoredProjection: definition?.toModelOutput !== undefined,
        callId,
        definition,
        output: raw,
        toolName,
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

export async function completeDetachedContinuation(
  runtime: StepRuntime,
  store: SessionStore,
  callId: string,
  toolName: string,
  definition: HarnessToolDefinition | undefined,
  val: JsonValue,
  isErr: boolean,
  usage?: TokenUsage,
): Promise<void> {
  const removed = store.view().turn.detached?.find((entry) => entry.callId === callId);
  const stateObj = removed && isObject(removed.state) ? removed.state : undefined;
  const innerState = stateObj && isObject(stateObj.state) ? stateObj.state : undefined;
  const taskId = typeof innerState?.taskId === "string" ? innerState.taskId : callId;
  await store.apply(
    endContinuation(store.view(), callId, isErr ? "failed" : "completed", {
      settleCall: isErr
        ? {
            error: typeof val === "string" ? val : JSON.stringify(val),
            outcome: "failed",
            ...(usage !== undefined && { usage }),
          }
        : {
            outcome: "completed",
            output: val,
            ...(usage !== undefined && { usage }),
          },
    }),
  );
  const projected = await projectContinuationOutput(
    runtime,
    store,
    callId,
    toolName,
    definition,
    val,
    isErr,
  );
  const summary = renderTaskResults([
    {
      body: renderModelOutputText(projected),
      status: isErr ? "failed" : "completed",
      taskId,
      tool: toolName,
    },
  ]);
  const waiter = (store.view().turn.continuations ?? []).find(
    (c) =>
      !c.detached &&
      c.kind === "detached-task-control" &&
      isObject(c.state) &&
      c.state.toolName === TASK_WAIT_TOOL_NAME &&
      typeof c.state.completed !== "string",
  );
  if (!waiter) {
    const view = store.view();
    const activeTurnId = activeTurnIdOf(view.projection);
    const queued = view.turn.queued;
    const queuedHasNonTaskResult =
      queued?.message !== undefined && frameworkMessageKindForStepInput(queued) !== "task.result";
    if (activeTurnId !== undefined || queuedHasNonTaskResult) {
      const msg = createFrameworkUserMessage("task.result", summary);
      const curSession = store.session();
      const hold = nextTaskHold.read(curSession.state);
      const nextState =
        hold !== undefined && hold.turnId === activeTurnId
          ? nextTaskHold.write(curSession.state, { ...hold, woke: true })
          : curSession.state;
      store.setSession(
        changeHistory(
          nextState === curSession.state ? curSession : { ...curSession, state: nextState },
          {
            append: [activeTurnId === undefined ? msg : anchorToTurn(msg, activeTurnId)],
          },
        ),
      );
      return;
    }
    await store.apply(
      queueInput(view, markFrameworkStepInput({ message: summary }, "task.result")),
    );
    return;
  }
  const { waiting: _w, ...unparked } = waiter;
  await replaceContinuation(store, {
    ...unparked,
    state: { ...(isObject(waiter.state) ? waiter.state : {}), completed: summary },
  });
}
