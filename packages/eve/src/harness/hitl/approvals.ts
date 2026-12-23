import {
  responseLedger,
  responseOf,
  settleInteraction,
  standingAnswers,
} from "./interaction-ledger.js";

export { openLimit, requestLimit, settleLimit } from "./limits.js";
export { expireSignIns, requireSignIn, withdrawSignIns } from "./sign-in-requests.js";
export type { RunnableCall } from "./interaction-ledger.js";

import { transition } from "#harness/session-machine/commit.js";
import type { SessionEvent } from "#protocol/session-event.js";
import type { ModelMessage, ToolResultPart } from "ai";
import {
  type ApprovalDecisionRecord,
  type ApprovalMemory,
  rememberDecisions,
} from "#approval/evaluation.js";

import { pendingApprovals } from "./approval-prompt.js";
import { INTERACTION_EXPIRED_REASON, isInteractionExpired } from "./deadlines.js";
import type { ResponderCheck } from "./responders.js";

import {
  approvalDenial,
  failedCall,
  resolveApprovalOutcome,
  unavailableToolMessage,
} from "#harness/approval-outcome.js";

import type { HarnessToolLookup } from "#harness/types.js";
import { callSettledFrom } from "#harness/call-facts.js";
import {
  approvalOpened,
  interactionSettled,
  signInInteractionId,
} from "#harness/interaction-facts.js";

import { SUPERSEDED_BY_MESSAGE } from "#protocol/session-projection/reader.js";
import type {
  InteractionOutcome,
  InteractionRequest,
} from "#protocol/session-events/families/interaction.js";

import type { RuntimeWorkflowTaskRequest } from "#shared/runtime-action-types.js";

import type { Transition } from "#harness/session-machine/commit.js";
import { type ResolvedStepInput } from "./delivery.js";
import type { ApprovalAsk, Batch, StepCoordinates } from "#harness/session-machine/view.js";
import {
  addBatch,
  approvalHold,
  batchApprovalAsks,
  batchRunningTasks,
  createBatch,
  readyPhase,
  setWorkPhase,
  settledPhase,
} from "#harness/session-machine/suspended-steps.js";
import { isDetachedOwnedBatch, type SessionView } from "#harness/session-machine/view.js";

export function askApprovals(
  view: SessionView,
  input: {
    readonly event: StepCoordinates;
    readonly excludedTools?: Batch["excludedTools"];
    readonly messages: readonly ModelMessage[];
    readonly requests: readonly ApprovalAsk[];
    readonly tasks: readonly RuntimeWorkflowTaskRequest[];
    readonly endsTurn?: Batch["endsTurn"];
    readonly program?: { readonly callId: string };
    readonly responseAuthRequiredRequestIds?: readonly string[];
    readonly requester?: Batch["requester"];
  },
): Transition {
  const requester = input.requester?.principalType === "anonymous" ? null : input.requester;
  const pendingStart = input.messages.findIndex((message) => message.role !== "tool");
  const committed = pendingStart === -1 ? input.messages : input.messages.slice(0, pendingStart);
  const turn = addBatch(
    view.turn,
    createBatch({
      endsTurn: input.endsTurn,
      event: input.event,
      excludedTools: input.excludedTools,
      messages: input.messages.slice(committed.length),
      owner: input.program?.callId,
      requester,
      requests: input.requests,
      responseAuthRequiredRequestIds: input.responseAuthRequiredRequestIds,
      tasks: input.tasks,
    }),
  );
  return transition({
    history: { append: committed },
    events: input.tasks.length > 0 ? [] : input.requests.map((ask) => approvalOpened(ask)),
    turn,
  });
}

export function askRecheckedApprovals(
  view: SessionView,
  input: {
    readonly requests: readonly ApprovalAsk[];
    readonly responseAuthRequiredRequestIds: readonly string[];
  },
): Transition {
  const events: SessionEvent[] = [];
  const responseAuth = new Set(input.responseAuthRequiredRequestIds);
  const batches = view.turn.batches.map((batch) => {
    const asks = input.requests.filter((ask) => Object.hasOwn(batch.work, ask.call.callId));
    if (asks.length === 0) return batch;
    if (batchRunningTasks(batch).length === 0) events.push(...asks.map(approvalOpened));
    let next = batch;
    for (const ask of asks) {
      const { callId, ...call } = ask.call;
      const { [callId]: _moved, ...rest } = next.work;
      next = {
        ...next,
        work: {
          ...rest,
          [callId]: { call, phase: approvalHold(ask, responseAuth.has(ask.interactionId)) },
        },
      };
    }
    return next;
  });
  return transition({
    events,
    turn: { ...view.turn, batches },
  });
}

export function responsePolicyRequestIds(
  tools: HarnessToolLookup,
  requests: readonly ApprovalAsk[],
): readonly string[] {
  return requests
    .filter((ask) => {
      const approval = tools.get(ask.call.toolName)?.approval;
      return (
        approval !== undefined && typeof approval !== "function" && approval.response !== undefined
      );
    })
    .map((ask) => ask.interactionId);
}

export function openDeferredApprovals(
  view: SessionView,
  requestsById?: ReadonlyMap<string, InteractionRequest>,
): Transition {
  const tables = view.projection.view;
  const events = view.turn.batches.flatMap((batch) =>
    batchRunningTasks(batch).length > 0
      ? []
      : batchApprovalAsks(batch)
          .filter((request) => tables.interactions[request.interactionId] === undefined)
          .map((request) => {
            const shaped = requestsById?.get(request.interactionId);
            return approvalOpened(shaped === undefined ? request : { ...request, request: shaped });
          }),
  );
  return transition({ events, turn: view.turn });
}

export function dispatch(
  view: SessionView,
  input: { readonly tasks: readonly RuntimeWorkflowTaskRequest[] },
): Transition {
  const batches = view.turn.batches.map((batch) => {
    const tasks = input.tasks.filter((task) => Object.hasOwn(batch.work, task.callId));
    if (tasks.length === 0) return batch;
    let next = batch;
    for (const task of tasks) {
      next = setWorkPhase(next, task.callId, () => ({ kind: "running_task", task }));
    }
    return next;
  });
  return transition({ events: [], turn: { ...view.turn, batches } });
}

export function admitAnswers(
  view: SessionView,
  input: {
    readonly delivery: ResolvedStepInput | undefined;
    readonly check: ResponderCheck;
    readonly ignoredDeliveryIds?: readonly string[];
    readonly responderContext?: Readonly<Record<string, readonly string[]>>;
  },
): Transition {
  const { check, delivery } = input;
  const tables = view.projection.view;
  const responses = responseLedger(tables);
  const refusedIds = new Set(check.refused.map(({ responseId }) => responseId));
  responses.submit(delivery?.answers ?? [], refusedIds);
  for (const { reason, responseId } of check.refused) {
    if (responseId !== undefined) responses.settle(responseId, "refused", reason);
  }
  for (const responseId of check.admit) responses.admit(responseId);
  const refusal = check.refused.map(({ reason }) => reason).join("\n");
  const carriers = (delivery?.answers ?? [])
    .filter(({ responseId }) => refusedIds.has(responseId))
    .map(({ deliveryId }) => deliveryId);
  const traced =
    carriers.length === check.refused.length && carriers.every((id) => id !== undefined);
  const refusedDeliveries = new Set(
    traced ? carriers : (delivery?.deliveries ?? []).map(({ deliveryId }) => deliveryId),
  );
  const refused: SessionEvent[] = [...refusedDeliveries]
    .filter((deliveryId) => tables.deliveries[deliveryId]?.status !== "settled")
    .map((deliveryId) => ({
      data: { deliveryId, outcome: "refused", reason: refusal },
      type: "delivery.settled",
    }));
  const ignored: SessionEvent[] = [...new Set(input.ignoredDeliveryIds ?? [])]
    .filter(
      (deliveryId) =>
        !refusedDeliveries.has(deliveryId) && tables.deliveries[deliveryId]?.status === "admitted",
    )
    .map((deliveryId) => ({
      data: { deliveryId, outcome: "ignored" },
      type: "delivery.settled",
    }));
  return transition({
    events: [...responses.facts(), ...refused, ...ignored],
    responders: check.weigh,
    ...(input.responderContext !== undefined && { responderContext: input.responderContext }),
    turn: view.turn,
  });
}

export function settleApprovals(
  view: SessionView,
  input: {
    readonly preserveBatchOwners?: ReadonlySet<string>;
    readonly steer: boolean;
  },
): Transition & { readonly answered: boolean } {
  const tables = view.projection.view;
  const standing = standingAnswers(tables);
  const answerOf = (request: ApprovalAsk) =>
    responseOf(request.interactionId, standing.get(request.interactionId));
  const responses = responseLedger(tables);
  let answered = false;
  const events: SessionEvent[] = [];
  const decisions: ApprovalDecisionRecord[] = [];
  const decide = (request: ApprovalAsk, outcome: InteractionOutcome, reason?: string) => {
    const answer = outcome === "withdrawn" ? undefined : standing.get(request.interactionId);
    if (answer !== undefined && (outcome === "accepted" || outcome === "declined"))
      decisions.push({ at: answer.introducedAt, outcome, request });
    events.push(
      settleInteraction(responses, request.interactionId, outcome, {
        answer,
        reason,
        response: outcome === "withdrawn" ? undefined : answerOf(request),
      }),
    );
  };
  const preservedOwners =
    input.preserveBatchOwners && input.preserveBatchOwners.size > 0
      ? (() => {
          const expanded = new Set(input.preserveBatchOwners);
          let grew = true;
          while (grew) {
            grew = false;
            for (const batch of view.turn.batches) {
              if (batch.owner === undefined || !expanded.has(batch.owner)) continue;
              for (const callId of Object.keys(batch.work)) {
                if (!expanded.has(callId)) {
                  expanded.add(callId);
                  grew = true;
                }
              }
            }
          }
          return expanded;
        })()
      : undefined;
  const batches = view.turn.batches.map((batch) => {
    const pending = pendingApprovals(view, batch).filter(
      (request) => tables.interactions[request.interactionId] !== undefined,
    );
    if (pending.length === 0) return batch;
    const complete = pending.every((request) => answerOf(request) !== undefined);
    const preserved =
      isDetachedOwnedBatch(view.turn, batch) ||
      (batch.owner !== undefined && preservedOwners?.has(batch.owner) === true);
    if ((!input.steer || preserved) && !complete) return batch;
    answered ||= complete;
    let next = batch;
    for (const request of pending) {
      const { callId } = request.call;
      const { approved: approves, reason, status } = resolveApprovalOutcome(answerOf(request));
      if (approves) {
        const responder = view.responders[standing.get(request.interactionId)?.responseId ?? ""];
        next = setWorkPhase(next, callId, () =>
          readyPhase({ interactionId: request.interactionId, responder: responder?.responder }),
        );
        decide(request, "accepted");
        continue;
      }
      if (status === "ignored") decide(request, "withdrawn", SUPERSEDED_BY_MESSAGE);
      else decide(request, status === "invalid" ? "invalid" : "declined");
      next = setWorkPhase(next, callId, () => settledPhase({ reason, type: "execution-denied" }));
      events.push(deniedCall(request, approvalDenial(request.interactionId, status, reason)));
    }
    return next;
  });
  const remembered = rememberDecisions(view.turn.remembered, decisions);
  return transition({
    answered,
    events: [...responses.facts(), ...events],
    turn: { ...view.turn, batches, remembered },
  });
}

function deniedCall(request: ApprovalAsk, output: ReturnType<typeof approvalDenial>): SessionEvent {
  const { callId, toolName } = request.call;
  return callSettledFrom(
    { callId, isError: true, kind: "tool-result", output, toolName },
    { cause: { interactionId: request.interactionId }, rejected: true },
  );
}

interface ApprovalClosing {
  readonly outcome: InteractionOutcome;
  readonly reason: string;
  readonly result: ToolResultPart["output"];
  readonly settled: SessionEvent;
}

function closeApprovals(
  view: SessionView,
  close: (request: ApprovalAsk) => ApprovalClosing | undefined,
): Transition {
  const tables = view.projection.view;
  const responses = responseLedger(tables);
  const closed = new Map<string, string>();
  const events: SessionEvent[] = [];
  const batches = view.turn.batches.map((batch) => {
    let next = batch;
    for (const request of pendingApprovals(view, batch)) {
      const closing = close(request);
      if (closing === undefined) continue;
      closed.set(request.interactionId, closing.reason);
      next = setWorkPhase(next, request.call.callId, () => settledPhase(closing.result));
      responses.closeOthers(request.interactionId, undefined);
      events.push(
        interactionSettled(request.interactionId, closing.outcome, { reason: closing.reason }),
        closing.settled,
      );
    }
    return next;
  });
  const withdrawnSignIns = new Set<string>();
  if (closed.size > 0) {
    for (const { interactionId, request, status, subject } of Object.values(tables.interactions)) {
      if (status !== "open" || request.kind !== "sign-in" || !("responseId" in subject)) continue;
      const approval = tables.responses[subject.responseId];
      const reason = approval === undefined ? undefined : closed.get(approval.interactionId);
      if (reason !== undefined) {
        withdrawnSignIns.add(interactionId);
        events.push(interactionSettled(interactionId, "withdrawn", { reason }));
      }
    }
  }
  const signIns =
    withdrawnSignIns.size === 0
      ? undefined
      : view.signIns.filter((challenge) => !withdrawnSignIns.has(signInInteractionId(challenge)));
  return transition({
    events: [...responses.facts(), ...events],
    ...(signIns !== undefined && { signIns }),
    turn: { ...view.turn, batches },
  });
}

export function expireApprovals(view: SessionView, now: number): Transition {
  const tables = view.projection.view;
  const admitted = standingAnswers(tables);
  const reason = INTERACTION_EXPIRED_REASON;
  return closeApprovals(view, (request) => {
    if (admitted.has(request.interactionId)) return undefined;
    const row = tables.interactions[request.interactionId];
    if (row === undefined || !isInteractionExpired(row, now)) return undefined;
    const output = approvalDenial(request.interactionId, "expired", reason);
    return {
      outcome: "expired",
      reason,
      result: { type: "error-json", value: output },
      settled: deniedCall(request, output),
    };
  });
}

export function withdrawUnavailable(
  view: SessionView,
  input: {
    readonly interactionIds: readonly string[];
    readonly searchable: boolean;
  },
): Transition {
  const gone = new Set(input.interactionIds);
  return closeApprovals(view, (request) => {
    if (!gone.has(request.interactionId)) return undefined;
    const { callId, toolName } = request.call;
    const reason = unavailableToolMessage(toolName, input.searchable);
    const failed = failedCall({ callId, message: reason, toolName });
    return {
      outcome: "withdrawn",
      reason,
      result: failed.part.output,
      settled: callSettledFrom(failed.result),
    };
  });
}

export function approvalMemory(view: SessionView): ApprovalMemory {
  return {
    pending: view.turn.batches.flatMap((batch) =>
      pendingApprovals(view, batch).flatMap((request) =>
        request.remember === undefined ? [] : [request.remember.key],
      ),
    ),
    remembered: view.turn.remembered,
  };
}
