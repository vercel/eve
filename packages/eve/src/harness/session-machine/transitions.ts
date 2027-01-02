import type { FactOf } from "#protocol/session-events/facts.js";
import type { ModelMessage } from "ai";

import type { AuthorizationChallenge } from "#harness/authorization.js";
import { callSettledFrom } from "#harness/call-facts.js";
import {
  contextStarted,
  controlAdmitted,
  deliveryApplied,
  delegatedUsageFact,
  errorInfoOf,
  fact,
  runSettledFacts,
  sessionEndedFacts,
  turnSettled,
} from "#harness/facts.js";
import { cascade, closeUnder } from "#harness/session-machine/cascade.js";
import { advanceProjection } from "#kernel/projection.js";
import { linesOf } from "#protocol/session-lines.js";
import {
  interruptedAttemptNote,
  interruptedCallResult,
  type InterruptedCall,
} from "#harness/interrupted-attempt.js";
import { isOpen } from "#protocol/session-projection/tree.js";
import { activeTurn, interactionOwner } from "#protocol/session-projection/selectors.js";
import type {
  RuntimeIdentity,
  TraceContext,
  SessionPredecessor,
} from "#protocol/session-events/families/session.js";
import {
  interactionOpened,
  interactionSettled,
  responseSettled,
  responseSubmitted,
  signInInteractionId,
} from "#harness/interaction-facts.js";
import type { ImportedMessage } from "#protocol/session-events/families/delivery.js";
import type { ControlDelivery } from "#harness/types.js";
import {
  inWorkPhase,
  isWorkApproved,
  reduceWorkPhase,
  shouldStopBatchOnCancel,
  shouldStopBatchOnFailure,
} from "#kernel/work-phase.js";
import type { SessionEvent } from "#protocol/session-event.js";
import type { Cause, Usage, UserPart } from "#protocol/session-events/envelope.js";
import type { TokenUsage } from "#shared/token-usage.js";
import {
  activeTurnIdOf,
  nextChangeId,
  openRunOf,
  type SessionProjection,
} from "#protocol/session-projection.js";
import type { InteractionOpenedData } from "#protocol/session-events/families/interaction.js";
import type {
  SessionView as PublicView,
  ResponseRow,
} from "#protocol/session-projection/tables.js";
import type { RuntimeActionResult } from "#shared/runtime-action-types.js";
import { definedFields } from "#shared/objects.js";
import type { JsonObject, JsonValue } from "#shared/json.js";
import type { Commit } from "#harness/types.js";
import { commitOf, transition, type Transition } from "./commit.js";
import type { HistoryChange } from "./history.js";
import { SIGN_IN_DECLINED, signInAttemptKey } from "#harness/hitl/sign-ins.js";
import { omitClientContext } from "#shared/client-context.js";
import type { StoppedCall } from "#harness/inline-tool-authorization.js";
import type { SkillLoadProvenance } from "#shared/step-catalog.js";
import type { ToolContinuation } from "#kernel/continuation.js";
import type { ApprovedCall, Batch, StepCoordinates, TurnState, Work } from "./state.js";
import type { RuntimeWorkflowTaskRequest } from "#shared/runtime-action-types.js";

export interface StoppedBatchCall {
  readonly approved?: boolean;
  readonly call?: InterruptedCall;
  readonly message?: string;
}

export interface ContinuationTransitionHooks {
  readonly kind: string;
  resumeBatch?(
    continuation: ToolContinuation,
    batch: Batch,
    stoppedCallOf?: (callId: string) => StoppedBatchCall,
  ): ToolContinuation;
  recoverInterrupted?(
    continuation: ToolContinuation,
    calls: ReadonlyMap<string, InterruptedCall>,
    options?: { readonly fullProjection?: true },
  ): ToolContinuation;
}
import { activeTurnId, aliveDetachedIds, turnPosition, type SessionView } from "./view.js";
import {
  addBatch,
  batchApprovalAsks,
  createBatch,
  isBatchComplete,
  renderBatchTranscript,
  setWorkPhase,
  updateBatchWork,
  workSignIns,
  type ToolResultPart,
} from "./suspended-steps.js";

export const unchanged = (view: SessionView, events: readonly SessionEvent[]) =>
  transition({ events, turn: view.turn });

export interface ConsumedDelivery {
  readonly deliveryId: string;
  readonly parts: readonly UserPart[];
  readonly history?: readonly ImportedMessage[];
  readonly principal?: import("#protocol/session-events/envelope.js").Principal;
  readonly reply?: true;
  readonly source?: import("#protocol/session-events/families/delivery.js").DeliverySource;
}

function followedTurn(projection: SessionProjection): string | null {
  const selection = projection.view.selection;
  if (selection === null) return null;
  return selection?.turnId ?? projection.view.session.latestTurnId ?? null;
}

function waitingDeliveries(
  projection: SessionProjection,
  deliveries: readonly ConsumedDelivery[],
): readonly ConsumedDelivery[] {
  return deliveries.filter(
    ({ deliveryId }) => projection.view?.deliveries[deliveryId]?.status === "admitted",
  );
}

const MAX_TURN_METADATA_BYTES = 65_536;

function normalizeTurnMetadata(metadata: JsonObject | undefined): JsonObject | undefined {
  if (metadata === undefined) return undefined;
  if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)) {
    throw new Error("Turn metadata must be a JSON object.");
  }
  const s = JSON.stringify(metadata);
  if (!s) throw new Error("Turn metadata must be JSON-serializable.");
  if (new TextEncoder().encode(s).byteLength > MAX_TURN_METADATA_BYTES) {
    throw new Error(`Turn metadata exceeds ${MAX_TURN_METADATA_BYTES} bytes.`);
  }
  return JSON.parse(s) as JsonObject;
}

export function consumed(delivery: ConsumedDelivery, turnId: string): SessionEvent {
  return fact("delivery.consumed", {
    deliveryId: delivery.deliveryId,
    history: (delivery.history?.length ?? 0) > 0 ? delivery.history : undefined,
    parts: delivery.parts,
    turnId,
  });
}

export function receive(
  view: SessionView,
  input: {
    readonly deliveries?: readonly ConsumedDelivery[];
    readonly cause?: Cause;
    readonly metadata?: JsonObject;
    readonly parent?: { readonly sessionId: string; readonly callId: string };
    readonly predecessor?: SessionPredecessor;
    readonly runtime?: RuntimeIdentity;
    readonly trace?: TraceContext;
  },
): Transition {
  const { projection } = view;
  const position = turnPosition(projection);
  const turnId = activeTurnId(position);
  const deliveries = waitingDeliveries(projection, input.deliveries ?? []);
  const first = deliveries[0];
  const cause: Cause =
    first === undefined ? (input.cause ?? { policy: "system" }) : { deliveryId: first.deliveryId };
  const { metadata, parent, predecessor, runtime, trace } = input;
  const events: SessionEvent[] = [];
  if (!position.sessionStarted) {
    events.push(fact("session.started", { parent, predecessor, runtime, trace }));
  }
  if (position.turnId === "") {
    const safeMetadata = normalizeTurnMetadata(metadata);
    events.push(
      fact("turn.started", {
        cause,
        follows: followedTurn(projection),
        ...(safeMetadata !== undefined && { metadata: safeMetadata }),
        trace,
        turnId,
      }),
    );
  }
  events.push(...deliveries.map((delivery) => consumed(delivery, turnId)));
  return unchanged(view, events);
}

export function join(
  view: SessionView,
  input: { readonly deliveries: readonly ConsumedDelivery[] },
): Transition {
  const { projection } = view;
  const open = waitingDeliveries(projection, input.deliveries);
  const turnId = activeTurnIdOf(projection);
  return unchanged(
    view,
    turnId === undefined
      ? open.map(({ deliveryId }) => deliveryApplied(deliveryId))
      : open.map((delivery) => consumed(delivery, turnId)),
  );
}

export function clearQueuedClientContext(view: SessionView): Transition {
  return transition({ events: [], turn: withoutQueuedClientContext(view.turn) });
}

function withoutQueuedClientContext(turn: TurnState): TurnState {
  if (turn.queued === undefined) return turn;
  const rest = omitClientContext(turn.queued);
  if (rest === turn.queued) return turn;
  const { queued: _queued, ...withoutQueued } = turn;
  return rest.message !== undefined ||
    rest.outputSchema !== undefined ||
    (rest.answers?.length ?? 0) > 0 ||
    (rest.context?.length ?? 0) > 0 ||
    (rest.history?.length ?? 0) > 0 ||
    (rest.deliveries?.length ?? 0) > 0 ||
    (rest.runtimeActionResults?.length ?? 0) > 0
    ? { ...withoutQueued, queued: rest }
    : withoutQueued;
}

export function complete(view: SessionView): Transition {
  const {
    endingStepTurnId: _endingStepTurnId,
    next: _next,
    ...turn
  } = withoutQueuedClientContext(view.turn);
  return transition({
    events: turnSettled(view.projection, { outcome: "completed" }),
    turn,
  });
}

export function setNextState(
  view: SessionView,
  next: NonNullable<SessionView["turn"]["next"]>,
): Transition {
  return transition({ events: [], turn: { ...view.turn, next } });
}

export function fail(
  view: SessionView,
  failure: {
    readonly code: string;
    readonly details?: JsonObject;
    readonly message: string;
    readonly terminal?: true;
    readonly usage?: Usage;
  },
): Transition {
  const stopped = view.turn.batches.filter(shouldStopBatchOnFailure);
  const error = errorInfoOf(failure);
  const turnId = activeTurnIdOf(view.projection);
  const runId = turnId === undefined ? undefined : openRunOf(view.projection, turnId);
  const events = [
    ...(runId === undefined
      ? []
      : runSettledFacts({ runId, outcome: "failed", error, usage: failure.usage })),
    ...turnSettled(view.projection, { error, outcome: "failed" }),
    ...(failure.terminal === undefined
      ? []
      : sessionEndedFacts(view.projection, {
          cause: turnId === undefined ? undefined : { turnId },
          error,
          outcome: "failed",
        })),
  ];
  const {
    endingStepTurnId: _endingStepTurnId,
    next: _next,
    ...turn
  } = withoutQueuedClientContext(view.turn);
  const committed = commitBatches(turn, stopped, () => CANCELLED_CALL_RESULT);
  const { endingStepTurnId: _droppedEnding, ...finalTurn } = committed.turn;
  return transition({
    events,
    history: committed.history,
    turn: finalTurn,
  });
}

export interface CallReceipt {
  readonly part: ToolResultPart;
  readonly result?: RuntimeActionResult;
  readonly usage?: TokenUsage;
}

function receiptOf(part: ToolResultPart): RuntimeActionResult {
  const { output } = part;
  return {
    callId: part.toolCallId,
    ...((output.type.startsWith("error") || output.type === "execution-denied") && {
      isError: true,
    }),
    kind: "tool-result",
    output: "value" in output ? (output.value as JsonValue) : (output.reason ?? null),
    toolName: part.toolName,
  };
}

export function recordDelegatedUsage(
  view: SessionView,
  callId: string | undefined,
  usage: Usage,
): Transition {
  return unchanged(view, [delegatedUsageFact(callId, usage)]);
}

export function settle(
  view: SessionView,
  input: { readonly endsTurn?: true; readonly results: readonly CallReceipt[] },
  continuations?: readonly ContinuationTransitionHooks[],
) {
  const events: SessionEvent[] = [];
  const batches = [...view.turn.batches];
  for (const { part, result = receiptOf(part), usage } of input.results) {
    const index = batches.findIndex((batch) => Object.hasOwn(batch.work, part.toolCallId));
    const batch = batches[index];
    if (batch === undefined) continue;
    const skillLoad =
      "skillLoad" in part
        ? (part as { readonly skillLoad?: SkillLoadProvenance }).skillLoad
        : undefined;
    const settledBatch = setWorkPhase(batch, part.toolCallId, (work) =>
      reduceWorkPhase(work.phase, { result: part.output, skillLoad, type: "settle" }),
    );
    batches[index] =
      input.endsTurn === true && settledBatch.endsTurn !== true
        ? { ...settledBatch, endsTurn: true }
        : settledBatch;
    const recorded = view.projection.view.calls[result.callId];
    const ownsRunningTask =
      recorded?.taskId !== undefined &&
      ((view.turn.detached?.some(
        (entry) =>
          entry.callId === result.callId ||
          (entry.task?.taskId ?? entry.callId) === recorded.taskId,
      ) ??
        false) ||
        (view.projection.view.tasks[recorded.taskId]?.status === "running" &&
          view.projection.view.tasks[recorded.taskId]?.startedBy.callId === result.callId));
    if (recorded !== undefined && !ownsRunningTask && recorded.status !== "settled") {
      events.push(callSettledFrom(result));
      if (usage !== undefined) events.push(delegatedUsageFact(result.callId, usage));
    }
  }
  const complete = batches.filter(isBatchComplete);
  return transition({
    ...commitBatches({ ...view.turn, batches }, complete, undefined, undefined, continuations),
    events,
  });
}

export function interruptStartedCalls(
  view: SessionView,
  continuations?: readonly ContinuationTransitionHooks[],
): Transition | undefined {
  const tables = view.projection.view;
  const work = new Map(view.turn.batches.flatMap((batch) => Object.entries(batch.work)));
  const calls = Object.values(tables.calls).filter(
    (row) =>
      row.status === "running" &&
      row.taskId === undefined &&
      !("callId" in row.owner) &&
      !(
        row.clearedBy !== undefined &&
        "policy" in row.clearedBy &&
        row.clearedBy.policy === "provider"
      ) &&
      !inWorkPhase(
        work.get(row.callId),
        "awaiting_approval",
        "awaiting_sign_in",
        "running_driver",
        "running_task",
      ),
  );
  const ownedCalls = Object.values(tables.calls).filter(
    (row) =>
      "callId" in row.owner &&
      row.taskId === undefined &&
      (row.status === "running" || row.status === "settled") &&
      !work.has(row.callId),
  );
  const childRunning = ownedCalls.filter((row) => row.status === "running");
  const recoverHooks = new Map(
    (continuations ?? []).flatMap((hook) =>
      hook.recoverInterrupted === undefined ? [] : [[hook.kind, hook.recoverInterrupted] as const],
    ),
  );
  const ownerBatch = new Set(
    view.turn.batches.flatMap((batch) => (batch.owner === undefined ? [] : [batch.owner])),
  );
  const attemptOf = (row: (typeof calls)[number]): InterruptedCall =>
    definedFields({
      error: row.error?.message,
      input: row.input,
      name: row.capability.name,
      outcome: row.outcome,
      output: row.output,
      started:
        row.status === "running" ||
        row.startedAt !== undefined ||
        row.clearedBy !== undefined ||
        row.outcome === "completed" ||
        row.outcome === "failed",
    });
  const ownedAttempts = new Map(ownedCalls.map((row) => [row.callId, attemptOf(row)]));
  let recoveredChanged = false;
  let recoveredTurn = view.turn;
  if (recoverHooks.size > 0 && ownedAttempts.size > 0) {
    const batches = view.turn.batches.map((batch) => {
      let next = batch;
      for (const [callId, entryWork] of Object.entries(batch.work)) {
        if (ownerBatch.has(callId) || !inWorkPhase(entryWork, "running_driver")) continue;
        const recover = recoverHooks.get(entryWork.phase.driver.kind);
        if (recover === undefined) continue;
        const entry: ToolContinuation = { callId, ...entryWork.phase.driver };
        const updated = recover(entry, ownedAttempts, { fullProjection: true });
        if (updated !== entry) {
          const { callId: _callId, ...nextDriver } = updated;
          next = setWorkPhase(next, callId, (current) =>
            reduceWorkPhase(current.phase, { driver: nextDriver, type: "start_driver" }),
          );
          recoveredChanged = true;
        }
      }
      return next;
    });
    if (recoveredChanged) recoveredTurn = { ...view.turn, batches };
    if (recoveredTurn.detached?.length) {
      let detachedChanged = false;
      const nextDetached = recoveredTurn.detached.map((entry) => {
        if (ownerBatch.has(entry.callId)) return entry;
        const recover = recoverHooks.get(entry.kind);
        if (recover === undefined) return entry;
        const updated = recover(entry, ownedAttempts, { fullProjection: true });
        if (updated !== entry) detachedChanged = true;
        return updated;
      });
      if (detachedChanged) {
        recoveredChanged = true;
        recoveredTurn = { ...recoveredTurn, detached: nextDetached };
      }
    }
  }
  if (calls.length === 0 && childRunning.length === 0 && !recoveredChanged) return undefined;
  const results = calls.flatMap((row) =>
    work.has(row.callId)
      ? [
          {
            part: {
              output: { type: "error-text" as const, value: interruptedCallResult(attemptOf(row)) },
              toolCallId: row.callId,
              toolName: row.capability.name,
              type: "tool-result" as const,
            },
          },
        ]
      : [],
  );
  const baseView = recoveredChanged ? { ...view, turn: recoveredTurn } : view;
  const settled =
    results.length === 0 ? unchanged(baseView, []) : settle(baseView, { results }, continuations);
  const note = interruptedAttemptNote(
    new Map(calls.flatMap((row) => (work.has(row.callId) ? [] : [[row.callId, attemptOf(row)]]))),
  );
  const appended = [
    ...(settled.history !== undefined && "append" in settled.history ? settled.history.append : []),
    ...(note === undefined ? [] : [note]),
  ];
  const runs = new Set(
    calls.flatMap(({ owner }) =>
      "runId" in owner && tables.runs[owner.runId]?.status !== "settled" ? [owner.runId] : [],
    ),
  );
  return transition({
    ...settled,
    events: [
      ...[...calls, ...childRunning].map(({ callId }) =>
        fact("call.settled", { callId, outcome: "interrupted", reason: "step-interrupted" }),
      ),
      ...[...runs].flatMap((runId) => runSettledFacts({ outcome: "interrupted", runId })),
    ],
    ...(appended.length > 0 && { history: { append: appended } }),
  });
}

export function discardAttempt(
  view: SessionView,
  input: {
    readonly runId: string;
    readonly ending: "retried" | "steered";
    readonly usage?: Usage;
  },
): Transition {
  const tables = view.projection.view;
  const ref = { family: "run" as const, id: input.runId };
  const work = input.ending === "steered" ? closeUnder(tables, ref, "steered") : [];
  if (!isOpen(tables, ref)) return unchanged(view, work);
  const run =
    input.ending === "retried"
      ? { outcome: "abandoned" as const, runId: input.runId, usage: input.usage }
      : {
          finishReason: "other",
          outcome: "completed" as const,
          runId: input.runId,
          usage: input.usage,
        };
  return unchanged(view, [...work, ...runSettledFacts(run)]);
}

export function saveContinuations(
  view: SessionView,
  continuations: readonly ToolContinuation[],
): Transition {
  const existingDetachedIds = new Set((view.turn.detached ?? []).map((entry) => entry.callId));
  const foreground = new Map<string, Omit<ToolContinuation, "callId">>();
  const detachedUpdates = new Map<string, ToolContinuation>();
  for (const entry of continuations) {
    if (entry.detached) {
      foreground.delete(entry.callId);
      detachedUpdates.delete(entry.callId);
      detachedUpdates.set(entry.callId, entry);
    } else if (!existingDetachedIds.has(entry.callId)) {
      detachedUpdates.delete(entry.callId);
      const { callId, ...driver } = entry;
      foreground.set(callId, driver);
    }
  }
  const events: SessionEvent[] = [];
  const turnId = activeTurnIdOf(view.projection);
  let detached = view.turn.detached;
  for (const entry of detachedUpdates.values()) {
    const taskId = entry.task?.taskId ?? entry.callId;
    const existed =
      detached?.some((e) => e.callId === entry.callId) ||
      view.projection.view.tasks[taskId] !== undefined;
    detached = [...(detached ?? []).filter((e) => e.callId !== entry.callId), entry];
    if (!existed) {
      const name = entry.task?.toolName ?? entry.kind;
      events.push({
        data: {
          kind: entry.task?.taskKind ?? "tool",
          name,
          startedBy: { callId: entry.callId },
          taskId,
        },
        ...(turnId !== undefined && { scope: { turnId } }),
        type: "task.started",
      });
    }
  }
  const batches =
    foreground.size || detachedUpdates.size
      ? view.turn.batches.map((batch) => {
          let next = batch;
          for (const [callId, driver] of foreground) {
            if (Object.hasOwn(next.work, callId)) {
              next = setWorkPhase(next, callId, (work) =>
                reduceWorkPhase(work.phase, { driver, type: "start_driver" }),
              );
            }
          }
          for (const callId of detachedUpdates.keys()) {
            if (Object.hasOwn(next.work, callId)) {
              next = setWorkPhase(next, callId, (work) =>
                reduceWorkPhase(work.phase, { type: "end_driver" }),
              );
            }
          }
          return next;
        })
      : view.turn.batches;
  return transition({
    events,
    turn: { ...view.turn, batches, detached: detached?.length ? detached : undefined },
  });
}

export function detachContinuation(
  view: SessionView,
  input: {
    readonly continuation: ToolContinuation;
    readonly receipt: CallReceipt;
  },
  continuations?: readonly ContinuationTransitionHooks[],
): Transition {
  const saved = saveContinuations(view, [input.continuation]);
  let projection = view.projection;
  if (saved.events.length > 0) {
    for (const line of linesOf(cascade(projection.view, saved.events), "")) {
      const position = projection.view.position;
      const lineEvents = "facts" in line ? line.facts : [line.progress];
      projection = advanceProjection(projection, line, position, lineEvents);
    }
  }
  const settled = settle(
    { ...view, projection, turn: saved.turn },
    { results: [input.receipt] },
    continuations,
  );
  return transition({
    ...settled,
    events: [...saved.events, ...settled.events],
  });
}

export function endContinuation(
  view: SessionView,
  callId: string,
  outcome: "cancelled" | "completed" | "failed" = "completed",
  detail?: { readonly error?: string; readonly output?: JsonValue; readonly reason?: string },
): Transition {
  const batches = view.turn.batches
    .filter((batch) => batch.owner !== callId)
    .map((batch) =>
      Object.hasOwn(batch.work, callId)
        ? setWorkPhase(batch, callId, (work) => reduceWorkPhase(work.phase, { type: "end_driver" }))
        : batch,
    );
  const existingDetached = view.turn.detached?.find((entry) => entry.callId === callId);
  const detached = view.turn.detached?.filter((entry) => entry.callId !== callId);
  const turnId = activeTurnIdOf(view.projection);
  const detachedTaskId = existingDetached?.task?.taskId ?? callId;
  const events: SessionEvent[] = [];
  const recordedCall = view.projection.view.calls[callId];
  if (
    existingDetached !== undefined &&
    recordedCall !== undefined &&
    recordedCall.status !== "settled" &&
    recordedCall.taskId === detachedTaskId
  ) {
    events.push(
      fact("call.settled", {
        callId,
        ...(outcome === "failed" &&
          detail?.error !== undefined && {
            error: { code: "TASK_FAILED", message: detail.error },
          }),
        outcome: outcome === "cancelled" ? "interrupted" : outcome,
        ...(outcome === "completed" && detail?.output !== undefined && { output: detail.output }),
        ...(outcome === "cancelled" && { reason: detail?.reason ?? "task-cancelled" }),
      }),
    );
  }
  if (
    existingDetached !== undefined &&
    (outcome !== "completed" || existingDetached.task?.keepTaskOpen !== true) &&
    view.projection.view.tasks[detachedTaskId]?.status === "running"
  ) {
    events.push({
      data: {
        outcome,
        ...(outcome === "cancelled" && detail?.reason !== undefined && { reason: detail.reason }),
        taskId: detachedTaskId,
      },
      ...(turnId !== undefined && { scope: { turnId } }),
      type: "task.ended",
    });
  }
  return transition({
    events,
    turn: { ...view.turn, batches, detached: detached?.length ? detached : undefined },
  });
}

export function suspendStep(
  view: SessionView,
  step: {
    readonly endsTurn?: true;
    readonly event: StepCoordinates;
    readonly excludedTools?: readonly string[];
    readonly messages: readonly ModelMessage[];
    readonly program?: { readonly callId: string };
    readonly tasks: readonly RuntimeWorkflowTaskRequest[];
  },
): Transition {
  return transition({
    events: [],
    turn: addBatch(
      view.turn,
      createBatch({
        endsTurn: step.endsTurn,
        event: step.event,
        excludedTools: step.excludedTools,
        messages: step.messages,
        owner: step.program?.callId,
        tasks: step.tasks,
      }),
    ),
  });
}

export function runnableCalls(view: SessionView, batch: Batch): readonly ApprovedCall[] {
  const waiting = new Set(view.signIns.map(signInAttemptKey));
  const calls: ApprovedCall[] = [];
  for (const [callId, work] of Object.entries(batch.work)) {
    if (!isWorkApproved(work)) continue;
    const signIns = workSignIns(work);
    if (signIns.some((challenge) => waiting.has(signInAttemptKey(challenge)))) continue;
    const { interactionId, responder } = work.phase;
    calls.push(
      definedFields({
        call: definedFields({
          callId,
          input: work.call.input,
          toolName: work.call.toolName,
          version: work.call.version,
        }),
        interactionId,
        responder,
        signIns: signIns.length ? signIns : undefined,
      }),
    );
  }
  return calls;
}

export function finishRun(
  view: SessionView,
  run: {
    readonly reason?: string;
    readonly taskId?: string;
    readonly requestIds?: Iterable<string>;
  },
): Transition {
  const ids = new Set(run.requestIds);
  const tables = view.projection.view;
  const withdrawn = Object.values(tables.interactions).filter(
    (row) =>
      row.status === "open" &&
      (ids.has(row.interactionId) ||
        (run.taskId !== undefined && interactionOwner(tables, row).taskId === run.taskId)),
  );
  return unchanged(
    view,
    withdrawn.map((row) => withdrawInteraction(row.interactionId, run.reason ?? "asker-ended")),
  );
}

export function withdrawInteraction(
  interactionId: string,
  reason: string,
  outcome: "withdrawn" | "interrupted" = "withdrawn",
): SessionEvent {
  return interactionSettled(interactionId, outcome, { reason });
}

export function askInteractions(view: SessionView, asks: readonly InteractionOpenedData[]) {
  return unchanged(view, asks.map(interactionOpened));
}

export function acceptAnswers(
  view: SessionView,
  answers: readonly ResponseRow[],
  outcomeOf?: (answer: ResponseRow) => "accepted" | "declined",
) {
  return unchanged(
    view,
    answers.flatMap((answer) => [
      responseSettled(answer.responseId, "applied"),
      interactionSettled(answer.interactionId, outcomeOf?.(answer) ?? "accepted", {
        cause: { responseId: answer.responseId },
        response: answer.value,
      }),
    ]),
  );
}

export function refuseAnswers(view: SessionView, answers: readonly ResponseRow[], reason: string) {
  const deliveryIds = new Set(answers.map((answer) => answer.deliveryId));
  return unchanged(view, [
    ...answers.map(({ responseId }) => responseSettled(responseId, "refused", reason)),
    ...[...deliveryIds].map((deliveryId) =>
      fact("delivery.settled", { deliveryId, outcome: "refused", reason }),
    ),
  ]);
}

export function settleMirroredInteractions(
  view: SessionView,
  settlements: readonly {
    readonly interactionId: string;
    readonly outcome: FactOf<"interaction.settled">["data"]["outcome"];
    readonly reason?: string;
  }[],
) {
  return unchanged(
    view,
    settlements.map((s) =>
      fact("interaction.settled", {
        interactionId: s.interactionId,
        outcome: s.outcome,
        ...(s.reason !== undefined && { reason: s.reason }),
      }),
    ),
  );
}

export function withdrawInteractions(
  view: SessionView,
  interactionIds: readonly string[],
  reason: string,
) {
  return unchanged(
    view,
    interactionIds.map((id) => withdrawInteraction(id, reason)),
  );
}

export function callSignIns(turn: TurnState): readonly AuthorizationChallenge[] {
  return turn.batches.flatMap((batch) => Object.values(batch.work).flatMap(workSignIns));
}

export function awaitSignIns(
  batch: Batch,
  input: {
    readonly stopped: readonly StoppedCall[];
    readonly challenges: readonly AuthorizationChallenge[];
    readonly requester?: Batch["requester"];
  },
): Batch {
  const stopped = input.stopped.filter(({ call }) => Object.hasOwn(batch.work, call.callId));
  if (stopped.length === 0) return batch;
  let next =
    batch.requester === undefined && input.requester !== undefined
      ? { ...batch, requester: input.requester }
      : batch;
  for (const { approval, call, connections } of stopped) {
    next = updateBatchWork(next, call.callId, (earlier): Work => ({
      call: {
        input: call.input,
        toolName: call.toolName,
        ...(call.version !== undefined && { version: call.version }),
      },
      phase: reduceWorkPhase(earlier.phase, {
        clearing: approval,
        signIns: input.challenges.filter((challenge) => connections.includes(challenge.name)),
        type: "require_sign_in",
      }),
    }));
  }
  return next;
}

function signInCallbackFacts(
  tables: PublicView,
  challenge: AuthorizationChallenge,
  settled: {
    readonly outcome: "accepted" | "declined" | "failed";
    readonly reason?: string;
    readonly retryable?: boolean;
  },
): SessionEvent[] {
  const interactionId = signInInteractionId(challenge);
  const row = tables.interactions[interactionId];
  if (row?.status !== "open") return [];
  const deliveryId = `callback_${interactionId}`;
  const responseId = `response_${deliveryId}`;
  const ended = interactionSettled(interactionId, settled.outcome, {
    cause: { responseId },
    ...(settled.reason !== undefined && { reason: settled.reason }),
  });
  return [
    { data: { deliveryId, source: { callback: "authorization" } }, type: "delivery.admitted" },
    responseSubmitted({ deliveryId, interactionId, responseId }),
    responseSettled(responseId, "applied"),
    settled.retryable === false
      ? { ...ended, data: { ...ended.data, response: { retryable: false } } }
      : ended,
    deliveryApplied(deliveryId),
  ];
}

export function signInsSettledCommit(
  view: Pick<SessionView, "projection">,
  challenges: readonly AuthorizationChallenge[],
  failure?: { readonly reason?: string; readonly retryable?: boolean },
): Commit | undefined {
  const tables = view.projection.view;
  const settled =
    failure === undefined
      ? { outcome: "accepted" as const }
      : {
          ...failure,
          outcome:
            failure.reason === SIGN_IN_DECLINED ? ("declined" as const) : ("failed" as const),
        };
  const events = challenges.flatMap((challenge) => signInCallbackFacts(tables, challenge, settled));
  return events.length === 0 ? undefined : commitOf(events);
}

export function callSignInsSettledCommit(
  view: Pick<SessionView, "projection">,
  call: ApprovedCall,
  failure?: { readonly reason?: string; readonly retryable?: boolean },
): Commit | undefined {
  return signInsSettledCommit(view, call.signIns ?? [], failure);
}

export function completeSignIn(
  view: SessionView,
  input: {
    readonly completions: readonly AuthorizationChallenge[];
    readonly declined: ReadonlySet<string>;
    readonly deferred?: ReadonlySet<string>;
  },
): Transition {
  const tables = view.projection.view;
  const reportedByCalls = new Set(callSignIns(view.turn).map(signInAttemptKey));
  return unchanged(
    view,
    input.completions.flatMap((challenge) => {
      if (challenge.attemptId !== undefined && input.deferred?.has(challenge.attemptId) === true) {
        return [];
      }
      const declined = challenge.attemptId !== undefined && input.declined.has(challenge.attemptId);
      if (!declined && reportedByCalls.has(signInAttemptKey(challenge))) return [];
      return signInCallbackFacts(
        tables,
        challenge,
        declined
          ? { outcome: "declined", reason: SIGN_IN_DECLINED, retryable: false }
          : { outcome: "accepted" },
      );
    }),
  );
}

export function controlDeliveryFor(view: SessionView, given?: ControlDelivery): ControlDelivery {
  return given ?? { deliveryId: `control_${String(view.projection.view.position)}` };
}

export function controlled(
  delivery: ControlDelivery | undefined,
  control: string,
  build: (cause: Cause | undefined) => Transition,
): Transition {
  if (delivery === undefined) return build(undefined);
  const transition = build({ deliveryId: delivery.deliveryId });
  return {
    ...transition,
    events: [
      controlAdmitted(delivery, control),
      ...transition.events,
      deliveryApplied(delivery.deliveryId),
    ],
  };
}

export const CANCELLED_CALL_RESULT = "The turn was cancelled before this call finished.";

export function cancel(view: SessionView, input: { readonly cause?: Cause } = {}): Transition {
  const { projection } = view;
  const turnId = activeTurnIdOf(projection);
  const stopped = view.turn.batches.filter((batch) =>
    shouldStopBatchOnCancel({ turnId: batch.key.turnId, work: batch.work }, turnId),
  );
  const stoppedRequestIds = new Set(
    stopped.flatMap((batch) => batchApprovalAsks(batch).map((ask) => ask.interactionId)),
  );
  const tables = projection.view;
  const events: SessionEvent[] = Object.values(tables.interactions)
    .filter(
      (row) =>
        row.status === "open" &&
        (view.relayedRequestIds.has(row.interactionId) ||
          stoppedRequestIds.has(row.interactionId) ||
          row.request.kind === "budget"),
    )
    .map((row) => withdrawInteraction(row.interactionId, "Cancelled.", "interrupted"));
  events.push(
    ...turnSettled(
      projection,
      { cause: input.cause, outcome: "cancelled" },
      activeTurn(tables)?.turnId ?? turnId,
    ),
    ...unreadSettled(view),
  );
  const { endingStepTurnId: _endingStepTurnId, next: _next, queued: _queued, ...turn } = view.turn;
  const committed = commitBatches(turn, stopped, () => CANCELLED_CALL_RESULT);
  const { endingStepTurnId: _droppedEnding, ...finalTurn } = committed.turn;
  return transition({
    events,
    history: committed.history,
    signIns: [],
    turn: finalTurn,
  });
}

function unreadSettled(view: SessionView): SessionEvent[] {
  const tables = view.projection.view;
  return (view.turn.queued?.deliveries ?? [])
    .filter(({ deliveryId }) => tables.deliveries[deliveryId]?.status === "admitted")
    .map(({ deliveryId }) => fact("delivery.settled", { deliveryId, outcome: "ignored" }));
}

export function orphanedChildBatches(
  batches: readonly Batch[],
  removedParents: readonly Batch[],
  detached?: readonly ToolContinuation[],
): readonly Batch[] {
  const removed = new Set(removedParents);
  const aliveDetached = aliveDetachedIds(detached);
  const droppedOwners = new Set(
    removedParents
      .flatMap((batch) => Object.keys(batch.work))
      .filter((ownerId) => !aliveDetached.has(ownerId)),
  );
  if (droppedOwners.size === 0) return [];

  const batchesByOwner = new Map<string, Batch[]>();
  for (const batch of batches) {
    if (batch.owner === undefined || removed.has(batch)) continue;
    const list = batchesByOwner.get(batch.owner);
    if (list === undefined) batchesByOwner.set(batch.owner, [batch]);
    else list.push(batch);
  }

  const orphaned: Batch[] = [];
  const queue = [...droppedOwners];
  for (let i = 0; i < queue.length; i += 1) {
    for (const batch of batchesByOwner.get(queue[i]!) ?? []) {
      if (removed.has(batch)) continue;
      removed.add(batch);
      orphaned.push(batch);
      for (const key of Object.keys(batch.work)) {
        if (!aliveDetached.has(key) && !droppedOwners.has(key)) {
          droppedOwners.add(key);
          queue.push(key);
        }
      }
    }
  }
  return orphaned;
}

export function commitBatches(
  turn: TurnState,
  completed: readonly Batch[],
  stoppedResultOf?: (callId: string) => string,
  stoppedBatchCallOf?: (callId: string) => StoppedBatchCall,
  continuations?: readonly ContinuationTransitionHooks[],
): { readonly history: HistoryChange; readonly turn: TurnState } {
  const responses = completed.filter((batch) => batch.owner === undefined);
  const owned = completed.filter((batch) => batch.owner !== undefined);
  const removed = new Set([
    ...completed,
    ...orphanedChildBatches(turn.batches, responses, turn.detached),
  ]);
  const endedTurnId = responses.find((batch) => batch.endsTurn === true)?.key.turnId;
  const remaining: TurnState = {
    ...turn,
    batches: turn.batches.filter((batch) => !removed.has(batch)),
    ...(endedTurnId !== undefined && { endingStepTurnId: endedTurnId }),
  };
  const resumed = resumeContinuationBatches(
    remaining,
    owned,
    stoppedBatchCallOf ??
      (stoppedResultOf === undefined
        ? undefined
        : (callId) => ({ message: stoppedResultOf(callId) })),
    continuations,
  );
  return {
    history: {
      append: responses.flatMap((batch) => renderBatchTranscript(batch, stoppedResultOf)),
    },
    turn: resumed,
  };
}

function resumeContinuationBatches(
  turn: TurnState,
  batches: readonly Batch[],
  stoppedCallOf: ((callId: string) => StoppedBatchCall) | undefined,
  hooks: readonly ContinuationTransitionHooks[] | undefined,
): TurnState {
  if (batches.length === 0 || hooks === undefined) return turn;
  const byKind = new Map(hooks.map((hook) => [hook.kind, hook]));
  let nextBatches: Batch[] | undefined;
  let nextDetached: ToolContinuation[] | undefined;
  for (const child of batches) {
    const ownerId = child.owner;
    if (ownerId === undefined) continue;
    const current = nextBatches ?? turn.batches;
    const index = current.findIndex((batch) => inWorkPhase(batch.work[ownerId], "running_driver"));
    if (index >= 0) {
      const parent = current[index]!;
      const owner = parent.work[ownerId];
      if (!inWorkPhase(owner, "running_driver")) continue;
      const { driver } = owner.phase;
      const resumeBatch = byKind.get(driver.kind)?.resumeBatch;
      if (resumeBatch === undefined) continue;
      const entry: ToolContinuation = { callId: ownerId, ...driver };
      const updated = resumeBatch(entry, child, stoppedCallOf);
      if (updated !== entry) {
        const { callId: _callId, ...nextDriver } = updated;
        nextBatches ??= [...turn.batches];
        nextBatches[index] = setWorkPhase(parent, ownerId, (work) =>
          reduceWorkPhase(work.phase, { driver: nextDriver, type: "start_driver" }),
        );
      }
      continue;
    }
    const currentDetached = nextDetached ?? turn.detached;
    const detachedIndex = currentDetached?.findIndex((entry) => entry.callId === ownerId) ?? -1;
    if (detachedIndex < 0) continue;
    const detachedEntry = currentDetached![detachedIndex]!;
    const resumeBatch = byKind.get(detachedEntry.kind)?.resumeBatch;
    if (resumeBatch === undefined) continue;
    const updated = resumeBatch(detachedEntry, child, stoppedCallOf);
    if (updated !== detachedEntry) {
      nextDetached ??= [...(turn.detached ?? [])];
      nextDetached[detachedIndex] = updated;
    }
  }
  return nextBatches !== undefined || nextDetached !== undefined
    ? {
        ...turn,
        ...(nextBatches !== undefined && { batches: nextBatches }),
        ...(nextDetached !== undefined && { detached: nextDetached }),
      }
    : turn;
}

export function clear(
  view: SessionView,
  input: {
    readonly cause?: Cause;
    readonly preservedDetached?: readonly ToolContinuation[];
  } = {},
): Transition {
  const { projection } = view;
  const changeId = nextChangeId(projection);
  return transition({
    history: { rewrite: [] },
    signIns: [],
    events: [
      ...clearedInteractions(view),
      ...turnSettled(projection, { cause: input.cause, outcome: "cancelled" }),
      ...unreadSettled(view),
      contextStarted({ cause: input.cause, changeId, kind: "clear" }),
      fact("context.settled", { changeId, kind: "clear", outcome: "completed", selects: null }),
    ],
    turn: {
      batches: [],
      ...(input.preservedDetached?.length && { detached: input.preservedDetached }),
      remembered: view.turn.remembered,
    } satisfies TurnState,
  });
}

function clearedInteractions(view: SessionView): SessionEvent[] {
  const tables = view.projection.view;
  return Object.values(tables.interactions)
    .filter((row) => row.status === "open" && !view.relayedRequestIds.has(row.interactionId))
    .map((row) =>
      withdrawInteraction(row.interactionId, "The context was cleared.", "interrupted"),
    );
}

type ChildScope = { readonly taskId?: string | undefined; readonly turnId: string };
const scopedChild = (s: ChildScope): ChildScope =>
  s.taskId === undefined ? { turnId: s.turnId } : { taskId: s.taskId, turnId: s.turnId };

export const openChild = (data: FactOf<"child.opened">["data"], scope: ChildScope): Commit =>
  commitOf([{ ...fact("child.opened", data), scope: scopedChild(scope) }]);

export const recordChildSent = (data: FactOf<"child.sent">["data"], scope: ChildScope): Commit =>
  commitOf([{ ...fact("child.sent", data), scope: scopedChild(scope) }]);

export const startChildTask = (data: FactOf<"task.started">["data"], scope: ChildScope): Commit =>
  commitOf([{ ...fact("task.started", data), scope: scopedChild(scope) }]);

export const endChildTask = (data: FactOf<"task.ended">["data"], turnId?: string): Commit =>
  commitOf([{ ...fact("task.ended", data), ...(turnId !== undefined && { scope: { turnId } }) }]);
