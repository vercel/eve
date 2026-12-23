import { type ApprovalDecisionRecord, rememberDecisions } from "#approval/evaluation.js";
import type { SubagentInteractionHookPayload } from "#channel/types.js";
import {
  approvalDenial,
  INTERACTION_EXPIRED_REASON,
  resolveApprovalOutcome,
  TOOL_EXECUTION_DENIED_MESSAGE,
} from "#harness/approval-outcome.js";
import { callSettledFrom, callStarted } from "#harness/call-facts.js";
import { approvedClearance } from "#harness/clearance.js";
import { deliveryApplied, defined, fact } from "#harness/facts.js";
import type { Relay, WorkflowAskRoute } from "#harness/hitl/relays.js";
import { signInAttemptKey, waitingSignIn, type CallsBack } from "#harness/hitl/sign-ins.js";
import {
  interactionSettled,
  responseAdmitted,
  responseSettled,
  responseSubmitted,
} from "#harness/interaction-facts.js";
import { interruptedCallResult, type InterruptedCall } from "#harness/interrupted-attempt.js";
import { matchesRelayedMirror, resolveRelaySubjectCallId } from "#kernel/relay.js";
import { recoverInterruptedBatch } from "#kernel/interrupted-batch.js";
import { inWorkPhase, isWorkApproved, reduceWorkPhase } from "#kernel/work-phase.js";
import type { ToolContinuation } from "#kernel/continuation.js";
import type { SessionEvent } from "#protocol/session-event.js";
import type { JsonObject, Principal, UserPart } from "#protocol/session-events/envelope.js";
import type { DeliverySource } from "#protocol/session-events/families/delivery.js";
import type { ResponseSubmittedData } from "#protocol/session-events/families/response.js";
import type { FactOf } from "#protocol/session-events/facts.js";
import type {
  InteractionRow,
  SessionView as PublicView,
} from "#protocol/session-projection/tables.js";
import type { RuntimeActionResult } from "#shared/action-types.js";
import type { Answer } from "#shared/input.js";
import type { JsonValue } from "#shared/json.js";
import { transition, type Transition } from "#harness/session-machine/commit.js";
import type { ApprovalAsk, Batch, TurnState } from "#harness/session-machine/state.js";
import {
  batchApprovalAsks,
  setWorkPhase,
  type ToolResultPart,
} from "#harness/session-machine/suspended-steps.js";
import {
  commitBatches,
  orphanedChildBatches,
  consumed,
  unchanged,
  withdrawInteraction,
  type ContinuationTransitionHooks,
} from "#harness/session-machine/transitions.js";
import type { SessionView } from "#harness/session-machine/view.js";

const FORWARDED_SHARE = /^(.+)_forwarded_\d+$/;

export function forwardedShareId(deliveryId: string, share: number): string {
  return share === 0 ? deliveryId : `${deliveryId}_forwarded_${share}`;
}

export function forwardedFrom(deliveryId: string): string {
  return FORWARDED_SHARE.exec(deliveryId)?.[1] ?? deliveryId;
}

export type TaskCancelReason =
  | "deployment-handoff"
  | "superseded-by-message"
  | "task-cancel"
  | "turn-cancelled"
  | "turn-ended";

export function clearedByAttempt(view: SessionView): Transition {
  return transition({
    events: [],
    history: { rewrite: [] },
    signIns: [],
    turn: { batches: [], remembered: view.turn.remembered },
  });
}

export interface TaskCallStart {
  readonly clearedBy?: import("#protocol/session-events/families/call.js").ClearedBy;
  readonly callId: string;
  readonly taskId: string;
  readonly turnId: string;
  readonly kind: "agent" | "tool";
  readonly name: string;
}

export interface PendingDispatch {
  readonly executing: readonly {
    readonly callId: string;
    readonly clearedBy?: import("#protocol/session-events/families/call.js").ClearedBy;
  }[];
  readonly started: readonly TaskCallStart[];
  readonly refused: readonly { readonly result: RuntimeActionResult; readonly policy: string }[];
}

export function refuseDispatchedCall(
  view: SessionView,
  input: { readonly policy: string; readonly result: RuntimeActionResult },
): Transition {
  return unchanged(view, [
    callSettledFrom(input.result, {
      cause: { policy: input.policy },
      rejected: view.projection.view.calls[input.result.callId]?.status !== "running",
    }),
  ]);
}

export function startDispatchedCalls(view: SessionView, pending: PendingDispatch): Transition {
  const introducedTasks = new Set(Object.keys(view.projection.view.tasks));
  return unchanged(view, [
    ...pending.executing.map(({ callId, clearedBy }) => callStarted(callId, { clearedBy })),
    ...pending.started.flatMap((task) => startTask(view, task, introducedTasks).events),
    ...pending.refused.map(({ policy, result }) =>
      callSettledFrom(result, {
        cause: { policy },
        rejected: view.projection.view.calls[result.callId]?.status !== "running",
      }),
    ),
  ]);
}

export function startTask(
  view: SessionView,
  task: TaskCallStart,
  introducedTasks?: Set<string>,
): Transition {
  const events: SessionEvent[] = [];
  const introduced =
    introducedTasks?.has(task.taskId) ?? view.projection.view.tasks[task.taskId] !== undefined;
  if (!introduced) {
    introducedTasks?.add(task.taskId);
    events.push({
      type: "task.started",
      data: {
        taskId: task.taskId,
        kind: task.kind,
        name: task.name,
        startedBy: { callId: task.callId },
      },
    });
  }
  if (view.projection.view.calls[task.callId]?.status !== "running") {
    events.push({
      type: "call.started",
      data: defined({ callId: task.callId, taskId: task.taskId, clearedBy: task.clearedBy }),
    });
  }
  return unchanged(view, events);
}

export type TaskCallOutcome =
  | { readonly status: "completed"; readonly output?: JsonValue }
  | { readonly status: "failed"; readonly error: string }
  | { readonly status: "cancelled"; readonly reason?: TaskCancelReason };

export function settleTask(
  view: SessionView,
  input: {
    readonly calls: readonly { readonly callId: string }[];
    readonly outcome: TaskCallOutcome;
  },
): Transition {
  const { outcome } = input;
  const output = outcome.status === "completed" ? outcome.output : undefined;
  const calls = input.calls.filter(
    ({ callId }) => view.projection.view.calls[callId]?.status !== "settled",
  );
  const first = input.calls[0]?.callId;
  const settled = calls.map(({ callId }) =>
    fact("call.settled", {
      callId,
      error:
        outcome.status === "failed" ? { code: "TASK_FAILED", message: outcome.error } : undefined,
      outcome: outcome.status === "cancelled" ? "interrupted" : outcome.status,
      output: callId === first ? output : undefined,
      outputOf:
        callId !== first && output !== undefined && first !== undefined
          ? { callId: first }
          : undefined,
      reason: outcome.status === "cancelled" ? (outcome.reason ?? "task-cancelled") : undefined,
    }),
  );
  return unchanged(view, settled);
}

export function endTask(
  view: SessionView,
  input: {
    readonly taskId: string;
    readonly outcome: TaskCallOutcome;
  },
): Transition {
  const tables = view.projection.view;
  const row = tables.tasks[input.taskId];
  if (row === undefined || row.status === "ended") return unchanged(view, []);
  const { outcome } = input;
  return unchanged(view, [
    fact("task.ended", {
      error:
        outcome.status === "failed" ? { code: "TASK_FAILED", message: outcome.error } : undefined,
      outcome: outcome.status,
      reason: outcome.status === "cancelled" ? (outcome.reason ?? "task-ended") : undefined,
      taskId: input.taskId,
    }),
  ]);
}

export function relay(
  view: SessionView,
  input: {
    readonly callsBack?: CallsBack;
    readonly payload: SubagentInteractionHookPayload;
    readonly relays?: ReadonlyMap<string, Relay>;
    readonly runId?: string;
    readonly workflowAsk?: WorkflowAskRoute;
  },
): Transition {
  const { payload } = input;
  const tables = view.projection.view;
  const route: Relay | undefined =
    payload.route === undefined
      ? undefined
      : {
          ...payload.route,
          ...(input.workflowAsk !== undefined && { workflowAsk: input.workflowAsk }),
          ...(input.runId !== undefined && { runId: input.runId }),
        };
  const events: SessionEvent[] = [];
  const upsert: Record<string, Relay> = {};
  const subjectCallId = resolveRelaySubjectCallId(tables, {
    callId: payload.callId,
    childSessionId: payload.childSessionId,
  });
  for (const event of payload.events) {
    const interactionId = event.data.interactionId;
    const mirror = tables.interactions[interactionId];
    const answersRoute = input.relays?.get(interactionId) ?? route;
    if (event.type === "interaction.opened" && subjectCallId === undefined) continue;
    if (
      event.type !== "interaction.opened" &&
      relayedMirror(tables, payload, interactionId) === undefined
    )
      continue;
    switch (event.type) {
      case "interaction.opened": {
        if (mirror !== undefined || subjectCallId === undefined) break;
        events.push({
          data: waitingSignIn(
            tables,
            {
              ...event.data,
              origin: event.data.origin ?? { interactionId, sessionId: payload.childSessionId },
              subject: { callId: subjectCallId },
            },
            input.callsBack,
          ),
          type: "interaction.opened",
        });
        if (route !== undefined && event.data.request.kind !== "sign-in")
          upsert[interactionId] = route;
        break;
      }
      case "interaction.settled":
        if (mirror?.status !== "open") break;
        events.push(...mirrorSettled(tables, event.data, answersRoute));
        break;
      case "response.admitted": {
        const answer =
          mirror === undefined
            ? undefined
            : forwardedAnswer(tables, interactionId, event.data.deliveryId, answersRoute);
        if (answer !== undefined && tables.responses[answer]?.status === "submitted")
          events.push(responseAdmitted(answer));
        break;
      }
      case "response.settled": {
        const answer =
          mirror === undefined
            ? undefined
            : forwardedAnswer(tables, interactionId, event.data.deliveryId, answersRoute);
        if (answer !== undefined && event.data.outcome !== "applied")
          events.push(responseSettled(answer, event.data.outcome, event.data.reason));
        break;
      }
    }
  }
  return Object.keys(upsert).length > 0
    ? { ...unchanged(view, events), relays: upsert }
    : unchanged(view, events);
}

export function relayedMirror(
  tables: PublicView,
  payload: SubagentInteractionHookPayload,
  interactionId: string,
): InteractionRow | undefined {
  const mirror = tables.interactions[interactionId];
  if (mirror === undefined) return undefined;
  return matchesRelayedMirror(tables, mirror, {
    callId: payload.callId,
    childSessionId: payload.childSessionId,
  })
    ? mirror
    : undefined;
}

function mirrorSettled(
  tables: PublicView,
  settled: FactOf<"interaction.settled">["data"],
  route: Relay | undefined,
): SessionEvent[] {
  const decided =
    settled.outcome === "accepted" ||
    settled.outcome === "declined" ||
    settled.outcome === "invalid";
  const named =
    settled.cause !== undefined && "deliveryId" in settled.cause
      ? settled.cause.deliveryId
      : undefined;
  const decider = decided
    ? forwardedAnswer(tables, settled.interactionId, named, route)
    : undefined;
  const events: SessionEvent[] =
    decider === undefined ? [] : [responseSettled(decider, "applied", settled.reason)];
  const cause =
    decider !== undefined
      ? { responseId: decider }
      : settled.cause !== undefined && ("policy" in settled.cause || "hook" in settled.cause)
        ? settled.cause
        : undefined;
  events.push(fact("interaction.settled", { ...settled, cause }));
  return events;
}

function forwardedAnswer(
  tables: PublicView,
  interactionId: string,
  deliveryId: string | undefined,
  route: Relay | undefined,
): string | undefined {
  const open = Object.values(tables.responses).filter(
    (row) => row.interactionId === interactionId && row.status !== "settled",
  );
  if (deliveryId === undefined) return open.length === 1 ? open[0]!.responseId : undefined;
  if (route?.remote !== undefined) {
    const receipts = route.receipts ?? {};
    const ours = Object.hasOwn(receipts, deliveryId) ? receipts[deliveryId] : undefined;
    return open.find((row) => row.deliveryId === ours)?.responseId;
  }
  const source = forwardedFrom(deliveryId);
  return (
    open.find((row) => row.deliveryId === deliveryId) ??
    open.find((row) => row.deliveryId === source)
  )?.responseId;
}

export function routeAnswer(
  view: SessionView,
  input: {
    readonly deliveries: readonly {
      readonly deliveryId: string;
      readonly metadata?: JsonObject;
      readonly principal?: Principal;
      readonly source?: DeliverySource;
      readonly consumed?: { readonly turnId: string; readonly parts: readonly UserPart[] };
      readonly continues?: true;
      readonly refused?: { readonly reason: string };
    }[];
    readonly forwarded: readonly ResponseSubmittedData[];
    readonly refused?: readonly { readonly responseId: string; readonly reason: string }[];
    readonly decided: readonly {
      readonly answer: Answer;
      readonly outcome: "accepted" | "declined";
    }[];
    readonly relays?: Readonly<Record<string, Relay>>;
    readonly withdrawn?: readonly string[];
  },
): Transition {
  const tables = view.projection.view;
  const events: SessionEvent[] = [];
  const admitted = new Set<string>();
  for (const delivery of input.deliveries) {
    if (tables.deliveries[delivery.deliveryId] !== undefined || admitted.has(delivery.deliveryId))
      continue;
    admitted.add(delivery.deliveryId);
    const { deliveryId, metadata, principal, source } = delivery;
    events.push(fact("delivery.admitted", defined({ deliveryId, metadata, principal, source })));
    if (delivery.consumed !== undefined) {
      events.push(
        consumed({ deliveryId, parts: delivery.consumed.parts }, delivery.consumed.turnId),
      );
    }
  }
  const known = (deliveryId: string) =>
    admitted.has(deliveryId) || tables.deliveries[deliveryId] !== undefined;
  const submitted = new Map<string, ResponseSubmittedData>();
  for (const binding of input.forwarded) {
    if (tables.responses[binding.responseId] !== undefined) continue;
    if (tables.interactions[binding.interactionId]?.status !== "open") continue;
    if (!known(binding.deliveryId)) continue;
    submitted.set(binding.responseId, binding);
    events.push(responseSubmitted(binding));
  }
  const refused = new Set<string>();
  for (const { reason, responseId } of input.refused ?? []) {
    if (refused.has(responseId)) continue;
    if (
      submitted.has(responseId) ||
      (tables.responses[responseId] !== undefined &&
        tables.responses[responseId]!.status !== "settled")
    ) {
      refused.add(responseId);
      events.push(responseSettled(responseId, "refused", reason));
    }
  }
  const settled = new Set<string>();
  for (const { answer, outcome } of input.decided) {
    const row = tables.interactions[answer.interactionId];
    if (row?.status !== "open" || settled.has(row.interactionId)) continue;
    settled.add(row.interactionId);
    const answers = [
      ...Object.values(tables.responses)
        .filter(
          (entry) =>
            entry.interactionId === row.interactionId &&
            entry.status !== "settled" &&
            !refused.has(entry.responseId),
        )
        .map((entry) => entry.responseId),
      ...[...submitted.values()]
        .filter(
          (binding) =>
            binding.interactionId === row.interactionId && !refused.has(binding.responseId),
        )
        .map((binding) => binding.responseId),
    ];
    const decider = answers.at(-1);
    if (decider !== undefined) events.push(responseSettled(decider, "applied"));
    events.push(
      interactionSettled(row.interactionId, outcome, {
        cause: decider === undefined ? undefined : { responseId: decider },
        response: answer,
      }),
    );
  }
  for (const interactionId of input.withdrawn ?? []) {
    if (tables.interactions[interactionId]?.status !== "open" || settled.has(interactionId))
      continue;
    settled.add(interactionId);
    events.push(withdrawInteraction(interactionId, "asker-ended"));
  }
  for (const delivery of input.deliveries) {
    if (
      delivery.consumed !== undefined ||
      delivery.continues === true ||
      !admitted.has(delivery.deliveryId)
    )
      continue;
    events.push(
      delivery.refused === undefined
        ? deliveryApplied(delivery.deliveryId)
        : fact("delivery.settled", {
            deliveryId: delivery.deliveryId,
            outcome: "refused",
            reason: delivery.refused.reason,
          }),
    );
  }
  return input.relays === undefined
    ? unchanged(view, events)
    : { ...unchanged(view, events), relays: input.relays };
}

export function matchSignIns(
  view: SessionView,
  input: { readonly attemptIds: readonly string[] },
): Transition {
  const matched = new Set(input.attemptIds);
  return {
    ...unchanged(view, []),
    signIns: view.signIns.filter((challenge) => !matched.has(signInAttemptKey(challenge))),
  };
}

export function stopInterruptedSteps(
  view: SessionView,
  input: {
    readonly calls: ReadonlyMap<string, InterruptedCall>;
    readonly settledInteractions: ReadonlySet<string>;
  },
  continuations?: readonly ContinuationTransitionHooks[],
): Transition & {
  readonly stopped: readonly Batch[];
} {
  const tables = view.projection.view;
  const stopped: Batch[] = [];
  const kept: Batch[] = [];
  const decisions: ApprovalDecisionRecord[] = [];

  for (const batch of view.turn.batches) {
    const asks = batchApprovalAsks(batch);
    const asksByCallId = new Map(asks.map((request) => [request.call.callId, request]));
    const settled = asks.filter((request) => input.settledInteractions.has(request.interactionId));
    for (const request of settled) {
      const interaction = tables.interactions[request.interactionId];
      if (interaction?.outcome !== "accepted" && interaction?.outcome !== "declined") continue;
      const cause = interaction.cause;
      const responseId =
        cause !== undefined && "responseId" in cause ? cause.responseId : undefined;
      const at = responseId === undefined ? 0 : (tables.responses[responseId]?.introducedAt ?? 0);
      decisions.push({ at, outcome: interaction.outcome, request });
    }
    const recovery = recoverInterruptedBatch(batch.work, (callId) => {
      const attempt = input.calls.get(callId);
      const ask = asksByCallId.get(callId);
      const interaction = ask === undefined ? undefined : tables.interactions[ask.interactionId];
      return {
        hasAttemptOutcome: attempt?.outcome !== undefined,
        interactionAccepted:
          interaction?.status === "settled" && interaction.outcome === "accepted",
        interactionSettled: ask !== undefined && input.settledInteractions.has(ask.interactionId),
        projectionCallStatus: tables.calls[callId]?.status,
        started: attempt?.started === true,
      };
    });
    if (recovery.reason === "started_call") {
      stopped.push(batch);
      continue;
    }
    if (recovery.reason === "unchanged") {
      kept.push(batch);
      continue;
    }
    let next = batch;
    for (const { action, callId } of recovery.updates) {
      if (action === "mark_ready") {
        const ask = asksByCallId.get(callId)!;
        const interaction = tables.interactions[ask.interactionId];
        const cause = interaction?.cause;
        const responder =
          cause !== undefined && "responseId" in cause
            ? view.responders[cause.responseId]?.responder
            : undefined;
        next = setWorkPhase(next, callId, (work) =>
          reduceWorkPhase(work.phase, {
            clearing: { interactionId: ask.interactionId, responder },
            type: "approve",
          }),
        );
      } else if (action === "settle_approval") {
        const ask = asksByCallId.get(callId)!;
        const part = settledRequestResult(tables, input.calls.get(callId), ask);
        next = setWorkPhase(next, callId, (work) =>
          reduceWorkPhase(work.phase, { result: part.output, type: "settle" }),
        );
      } else {
        const work = next.work[callId]!;
        const interactionId = isWorkApproved(work) ? work.phase.interactionId : undefined;
        const part = settledRequestResult(tables, input.calls.get(callId), {
          call: { callId, input: work.call.input, toolName: work.call.toolName },
          interactionId,
        });
        next = setWorkPhase(next, callId, (current) =>
          reduceWorkPhase(current.phase, { result: part.output, type: "settle" }),
        );
      }
    }
    if (recovery.disposition === "keep") kept.push(next);
    else stopped.push(next);
  }

  const remembered = rememberDecisions(view.turn.remembered, decisions);
  const approvalOptions = (callId: string) => ({
    approved: approvedClearance(tables, callId) !== undefined,
  });
  const orphaned = orphanedChildBatches(
    kept,
    stopped.filter((batch) => batch.owner === undefined),
    view.turn.detached,
  );
  const { history, turn } = commitBatches(
    { ...view.turn, batches: kept, remembered },
    stopped,
    (callId) => interruptedCallResult(input.calls.get(callId), approvalOptions(callId)),
    (callId) => ({
      approved: approvalOptions(callId).approved,
      call: input.calls.get(callId),
    }),
    continuations,
  );
  const recovered = recoverContinuations(turn, input.calls, continuations);
  return transition({
    events: [],
    history,
    stopped: [...stopped, ...orphaned],
    turn: recovered,
  });
}

function settledRequestResult(
  tables: PublicView,
  attempt: InterruptedCall | undefined,
  request: { readonly call: ApprovalAsk["call"]; readonly interactionId?: string },
): ToolResultPart {
  const { callId, toolName } = request.call;
  const interaction =
    request.interactionId === undefined ? undefined : tables.interactions[request.interactionId];
  const output: ToolResultPart["output"] =
    interaction?.outcome === "expired"
      ? {
          type: "error-json",
          value: approvalDenial(interaction.interactionId, "expired", INTERACTION_EXPIRED_REASON),
        }
      : interaction?.outcome === "declined" ||
          interaction?.outcome === "invalid" ||
          (interaction?.outcome === "withdrawn" && attempt?.outcome !== "failed")
        ? { reason: resolveApprovalOutcome(interaction.response).reason, type: "execution-denied" }
        : attempt?.outcome === "rejected"
          ? {
              reason: attempt.error ?? TOOL_EXECUTION_DENIED_MESSAGE,
              type: "execution-denied",
            }
          : {
              type: "error-text",
              value: attempt?.error ?? interruptedCallResult(attempt),
            };
  return { output, toolCallId: callId, toolName, type: "tool-result" };
}

function recoverContinuations(
  turn: TurnState,
  calls: ReadonlyMap<string, InterruptedCall>,
  hooks: readonly ContinuationTransitionHooks[] | undefined,
): TurnState {
  if (hooks === undefined) return turn;
  const byKind = new Map(hooks.map((hook) => [hook.kind, hook]));
  let changed = false;
  const batches = turn.batches.map((batch) => {
    let next = batch;
    for (const [callId, work] of Object.entries(batch.work)) {
      if (!inWorkPhase(work, "running_driver")) continue;
      const recover = byKind.get(work.phase.driver.kind)?.recoverInterrupted;
      if (recover === undefined) continue;
      const entry: ToolContinuation = { callId, ...work.phase.driver };
      const updated = recover(entry, calls);
      if (updated !== entry) {
        const { callId: _callId, ...nextDriver } = updated;
        next = setWorkPhase(next, callId, (work) =>
          reduceWorkPhase(work.phase, { driver: nextDriver, type: "start_driver" }),
        );
        changed = true;
      }
    }
    return next;
  });
  return changed ? { ...turn, batches } : turn;
}

export { endChildTask, openChild, recordChildSent, startChildTask } from "./transitions.js";
