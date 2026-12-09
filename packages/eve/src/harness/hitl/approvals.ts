import { transition } from "#harness/session-machine/commit.js";
import type { SessionEvent } from "#protocol/session-event.js";
import type { ModelMessage } from "ai";
import {
  type ApprovalDecisionRecord,
  type ApprovalMemory,
  rememberDecisions,
} from "#approval/evaluation.js";

import { pendingApprovals } from "./approval-prompt.js";
import type { ResponderCheck } from "./responders.js";
import type { AuthorizationChallenge } from "#harness/authorization.js";
import type { StoppedCall } from "#harness/inline-tool-authorization.js";
import {
  signInAttemptKey,
  supersededChallenges,
  withSignIns,
  type SignInWaiter,
} from "./sign-ins.js";
import {
  failedCall,
  resolveApprovalOutcome,
  TOOL_EXECUTION_DENIED_MESSAGE,
  unavailableToolMessage,
} from "#harness/approval-outcome.js";
import { coalesceTurnInputs } from "#harness/messages.js";
import { limitDecision, type LimitAsk } from "#harness/hitl/budget-request.js";
import type { HarnessStepInput, HarnessToolLookup, SubmittedAnswer } from "#harness/types.js";
import { callSettledFrom } from "#harness/call-facts.js";
import {
  approvalOpened,
  interactionOpened,
  interactionSettled,
  responseAdmitted,
  responseSettled,
  responseSubmitted,
  signInInteractionId,
  signInOpened,
} from "#harness/interaction-facts.js";
import { isWorkApproved } from "#kernel/work-phase.js";
import { interactionOwner } from "#protocol/session-projection/selectors.js";
import { openRequests, SUPERSEDED_BY_MESSAGE } from "#protocol/session-projection/reader.js";
import type { InteractionOutcome } from "#protocol/session-events/families/interaction.js";
import type { ResponseOutcome } from "#protocol/session-events/families/response.js";
import type {
  InteractionRow,
  ResponseRow,
  SessionView as PublicView,
} from "#protocol/session-projection/tables.js";
import type { RuntimeWorkflowTaskRequest } from "#shared/runtime-action-types.js";
import type { Answer } from "#shared/input.js";
import type { Transition } from "#harness/session-machine/commit.js";
import { isEmptyInput, type ResolvedStepInput } from "./delivery.js";
import type {
  ApprovalAsk,
  ApprovedCall,
  Batch,
  StepCoordinates,
  TurnState,
} from "#harness/session-machine/view.js";
import { awaitSignIns, runnableCalls, settle } from "#harness/session-machine/transitions.js";
import {
  addBatch,
  approvalHold,
  batchApprovalAsks,
  batchRunningTasks,
  createBatch,
  readyPhase,
  setWorkPhase,
  settledPhase,
  workSignIns,
} from "#harness/session-machine/suspended-steps.js";
import {
  ownOpenRequestIds,
  turnPosition,
  type SessionView,
} from "#harness/session-machine/view.js";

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

export function openDeferredApprovals(view: SessionView): Transition {
  const tables = view.projection.view;
  const events = view.turn.batches.flatMap((batch) =>
    batchRunningTasks(batch).length > 0
      ? []
      : batchApprovalAsks(batch)
          .filter((request) => tables.interactions[request.interactionId] === undefined)
          .map(approvalOpened),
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

export function clearQueuedInput(view: SessionView): Transition {
  return transition({ events: [], turn: { ...view.turn, queued: undefined } });
}

export function queueInput(view: SessionView, input: HarnessStepInput | undefined): Transition {
  return transition({ events: [], turn: withQueued(view.turn, input) });
}

function withQueued(turn: TurnState, queued: HarnessStepInput | undefined): TurnState {
  if (queued === undefined || isEmptyInput(queued)) return turn;
  return {
    ...turn,
    queued: turn.queued === undefined ? queued : coalesceTurnInputs(turn.queued, queued),
  };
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
  responses.submit(delivery?.answers ?? []);
  for (const { reason, responseId } of check.refused) {
    if (responseId !== undefined) responses.settle(responseId, "refused", reason);
  }
  for (const responseId of check.admit) responses.admit(responseId);
  const refusal = check.refused.map(({ reason }) => reason).join("\n");
  const refusedIds = new Set(check.refused.map(({ responseId }) => responseId));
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

function standingAnswers(tables: PublicView): ReadonlyMap<string, ResponseRow> {
  const standing = new Map<string, ResponseRow>();
  const rows = Object.values(tables.responses).sort((a, b) => a.introducedAt - b.introducedAt);
  for (const row of rows) {
    if (row.status === "admitted") standing.set(row.interactionId, row);
  }
  return standing;
}

function responseOf(interactionId: string, row: ResponseRow | undefined): Answer | undefined {
  if (row?.value === undefined) return undefined;
  const response: { interactionId: string; optionId?: string; text?: string } = { interactionId };
  if (row.value.optionId !== undefined) response.optionId = row.value.optionId;
  if (row.value.text !== undefined) response.text = row.value.text;
  return response;
}

export interface RunnableCall {
  readonly approval: ApprovedCall;
  readonly batch: Batch;
}

function settleInteraction(
  responses: ReturnType<typeof responseLedger>,
  interactionId: string,
  outcome: InteractionOutcome,
  options: {
    readonly answer?: ResponseRow;
    readonly reason?: string;
    readonly response?: Answer;
  } = {},
): SessionEvent {
  const { answer, reason, response } = options;
  if (answer !== undefined) responses.settle(answer.responseId, "applied");
  responses.closeOthers(interactionId, answer?.responseId);
  return interactionSettled(interactionId, outcome, {
    cause: answer === undefined ? undefined : { responseId: answer.responseId },
    reason,
    response,
  });
}

export function settleApprovals(
  view: SessionView,
  input: {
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
  const batches = view.turn.batches.map((batch) => {
    const pending = pendingApprovals(view, batch).filter(
      (request) => tables.interactions[request.interactionId] !== undefined,
    );
    if (pending.length === 0) return batch;
    const complete = pending.every((request) => answerOf(request) !== undefined);
    if (!input.steer && !complete) return batch;
    answered ||= complete;
    let next = batch;
    for (const request of pending) {
      const { callId, toolName } = request.call;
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
      const settled = callSettledFrom(
        {
          callId,
          isError: true,
          kind: "tool-result",
          output: {
            approval: { interactionId: request.interactionId, status },
            code: "TOOL_EXECUTION_DENIED",
            message: reason ?? TOOL_EXECUTION_DENIED_MESSAGE,
            tool: { result: "not_run" },
          },
          toolName,
        },
        { rejected: true },
      );
      events.push({
        ...settled,
        data: { ...settled.data, cause: { interactionId: request.interactionId } },
      });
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

export function withdrawUnavailable(
  view: SessionView,
  input: {
    readonly interactionIds: readonly string[];
    readonly searchable: boolean;
  },
): Transition {
  const tables = view.projection.view;
  const responses = responseLedger(tables);
  const gone = new Set(input.interactionIds);
  const events: SessionEvent[] = [];
  const batches = view.turn.batches.map((batch) => {
    let next = batch;
    for (const request of pendingApprovals(view, batch)) {
      if (!gone.has(request.interactionId)) continue;
      const { callId, toolName } = request.call;
      const message = unavailableToolMessage(toolName, input.searchable);
      const failed = failedCall({ callId, message, toolName });
      next = setWorkPhase(next, callId, () => settledPhase(failed.part.output));
      responses.closeOthers(request.interactionId, undefined);
      events.push(
        interactionSettled(request.interactionId, "withdrawn", { reason: message }),
        callSettledFrom(failed.result),
      );
    }
    return next;
  });
  return transition({
    events: [...responses.facts(), ...events],
    turn: { ...view.turn, batches },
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

const INVALID_BUDGET_ANSWER = "The budget prompt takes Continue or Stop.";

export function openLimit(
  view: SessionView,
): { readonly row: InteractionRow; readonly turnId?: string } | undefined {
  const own = ownOpenRequestIds(view);
  const tables = view.projection.view;
  const row = openRequests(tables).find(
    (open) => open.request.kind === "budget" && own.has(open.interactionId),
  );
  return row === undefined ? undefined : { row, turnId: interactionOwner(tables, row).turnId };
}

export function requestLimit(view: SessionView, ask: LimitAsk): Transition {
  const { turnId } = turnPosition(view.projection);
  return transition({
    events: [interactionOpened({ ...ask, subject: { turnId } })],
    turn: view.turn,
  });
}

export function settleLimit(view: SessionView): Transition & {
  readonly limit?: { readonly granted: boolean };
} {
  const open = openLimit(view);
  const tables = view.projection.view;
  const interactionId = open?.row.interactionId;
  const answer =
    interactionId === undefined ? undefined : standingAnswers(tables).get(interactionId);
  const response = interactionId === undefined ? undefined : responseOf(interactionId, answer);
  if (
    open === undefined ||
    interactionId === undefined ||
    answer === undefined ||
    response === undefined
  )
    return transition({ events: [], turn: view.turn });
  const responses = responseLedger(tables);
  const granted = limitDecision(response);
  if (granted === undefined) {
    responses.settle(answer.responseId, "refused", INVALID_BUDGET_ANSWER);
    return transition({ events: responses.facts(), turn: view.turn });
  }
  const settled = settleInteraction(
    responses,
    interactionId,
    granted.granted ? "accepted" : "declined",
    { answer, response },
  );
  return transition({
    events: [...responses.facts(), settled],
    limit: granted,
    turn: view.turn,
  });
}

export function withdrawSignIns(
  view: SessionView,
  reason: string,
  continuations?: readonly import("#harness/session-machine/transitions.js").ContinuationTransitionHooks[],
): Transition {
  const tables = view.projection.view;
  const waiting = view.turn.batches.flatMap((batch) => {
    const runnableIds = new Set(runnableCalls(view, batch).map((entry) => entry.call.callId));
    return Object.entries(batch.work).flatMap(([callId, work]) =>
      isWorkApproved(work) && !runnableIds.has(callId)
        ? [{ callId, signIns: workSignIns(work), toolName: work.call.toolName }]
        : [],
    );
  });
  const withdrawn = [...view.signIns, ...waiting.flatMap((call) => call.signIns)];
  const events = [
    ...new Map(withdrawn.map((challenge) => [signInAttemptKey(challenge), challenge])).values(),
  ].flatMap((challenge) => {
    const interactionId = signInInteractionId(challenge);
    return tables.interactions[interactionId]?.status === "open"
      ? [interactionSettled(interactionId, "withdrawn", { reason })]
      : [];
  });
  const settled = settle(
    view,
    {
      results: waiting.map(({ callId, toolName }) =>
        failedCall({ callId, message: reason, toolName }),
      ),
    },
    continuations,
  );
  return transition({ ...settled, events: [...events, ...settled.events], signIns: [] });
}

export function requireSignIn(
  view: SessionView,
  input: {
    readonly challenges: readonly AuthorizationChallenge[];
    readonly calls?: readonly StoppedCall[];
    readonly waitOn?: SignInWaiter;
    readonly queued?: HarnessStepInput;
    readonly requester?: Batch["requester"];
  },
): Transition {
  const { turnId } = turnPosition(view.projection);
  const tables = view.projection.view;
  const opening = input.challenges.filter(
    (challenge) => tables.interactions[signInInteractionId(challenge)] === undefined,
  );
  const superseded = new Set(
    supersededChallenges(view.signIns, input.challenges)
      .map(signInInteractionId)
      .filter((interactionId) => tables.interactions[interactionId]?.status === "open"),
  );
  const events: SessionEvent[] = [
    ...[...superseded].map((interactionId) =>
      interactionSettled(interactionId, "abandoned", {
        reason: "Superseded by a newer authorization attempt.",
      }),
    ),
    ...opening.map((challenge) => {
      const opened = signInOpened(challenge, {
        subject:
          challenge.candidateId !== undefined &&
          tables.responses[challenge.candidateId] !== undefined
            ? { responseId: challenge.candidateId }
            : { turnId },
      });
      return { ...opened, data: input.waitOn?.(tables, opened.data, superseded) ?? opened.data };
    }),
  ];
  const turn = withQueued(view.turn, input.queued);
  const signIns = withSignIns(view.signIns, input.challenges);
  const { calls } = input;
  const batches =
    calls === undefined
      ? turn.batches
      : turn.batches.map((batch) =>
          awaitSignIns(batch, {
            challenges: input.challenges,
            requester: input.requester,
            stopped: calls,
          }),
        );
  return transition({ events, signIns, turn: { ...turn, batches } });
}

interface ResponseLedger {
  submit(answers: readonly SubmittedAnswer[]): void;
  admit(responseId: string): void;
  settle(responseId: string, outcome: ResponseOutcome, reason?: string): void;
  closeOthers(interactionId: string, decidedBy: string | undefined): void;
  facts(): SessionEvent[];
}

function responseLedger(tables: PublicView): ResponseLedger {
  const facts: SessionEvent[] = [];
  const fresh = new Map<string, SubmittedAnswer>();
  const status = new Map<string, "submitted" | "admitted" | "settled">();
  for (const row of Object.values(tables.responses)) status.set(row.responseId, row.status);
  const submit = (answers: readonly SubmittedAnswer[]) => {
    for (const answer of answers) {
      const { deliveryId, interactionId, optionId, responseId, text } = answer;
      if (status.has(responseId)) continue;
      if (tables.interactions[interactionId]?.status !== "open") continue;
      fresh.set(responseId, answer);
      status.set(responseId, "submitted");
      const value: { optionId?: string; text?: string } = {};
      if (optionId !== undefined) value.optionId = optionId;
      if (text !== undefined) value.text = text;
      facts.push(responseSubmitted({ deliveryId, interactionId, responseId, value }));
    }
  };
  const interactionOf = (responseId: string) =>
    fresh.get(responseId)?.interactionId ?? tables.responses[responseId]?.interactionId;
  const order = (responseId: string) =>
    tables.responses[responseId]?.introducedAt ?? Number.MAX_SAFE_INTEGER;
  const openFor = (interactionId: string) =>
    [...status]
      .filter(([id, state]) => state !== "settled" && interactionOf(id) === interactionId)
      .map(([id]) => id)
      .sort((a, b) => order(a) - order(b));
  const settle = (responseId: string, outcome: ResponseOutcome, reason?: string) => {
    const current = status.get(responseId);
    if (current === undefined || current === "settled") return;
    status.set(responseId, "settled");
    facts.push(responseSettled(responseId, outcome, reason));
  };
  return {
    admit(responseId) {
      if (status.get(responseId) !== "submitted") return;
      const interactionId = interactionOf(responseId);
      if (interactionId !== undefined) {
        for (const other of openFor(interactionId)) {
          if (other !== responseId && status.get(other) === "admitted")
            settle(other, "abandoned", "revised");
        }
      }
      status.set(responseId, "admitted");
      facts.push(responseAdmitted(responseId));
    },
    closeOthers(interactionId, decidedBy) {
      for (const other of openFor(interactionId)) {
        if (other === decidedBy) continue;
        settle(other, status.get(other) === "admitted" ? "abandoned" : "withdrawn");
      }
    },
    facts: () => facts,
    submit,
    settle,
  };
}
