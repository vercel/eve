import { pendingSessionEnd } from "#definitions/continuation.js";
import { EARLIER_REMOTE_CALLER_CONTEXT_KEY_NAME } from "#context/key-names.js";
import { readSerializedSessionSchedule, turnCapabilities } from "#context/session-schedule.js";
import { formatEarlierRemoteCallerInputError } from "#protocol/remote-agent-protocol.js";
import { controlDeliveryOf } from "#execution/session/control-delivery.js";

import type { SessionCapabilities, TurnCaller } from "#channel/types.js";
import { readDurableSession, type DurableSessionState } from "#execution/durable-session-store.js";
import type { SessionStepInput } from "#execution/publish-session-events.js";
import type {
  SessionStateTransition,
  WithSessionStateDelta,
} from "#execution/session/state-delta.js";
import type { SessionInputQueue } from "#execution/session/input-queue.js";
import { resolveTurnPrincipal } from "#execution/session/principal.js";
import { readHitlState } from "#harness/hitl/index.js";
import { sessionView } from "#harness/session-machine/commit.js";
import {
  isBetweenTurns,
  ownOpenRequestIds,
  storedProjection,
} from "#harness/session-machine/view.js";
import { earliestInteractionDeadline, parseInteractionExpiresAt } from "#kernel/wait.js";
import type { SessionInboxReader } from "#execution/session-inbox/inbox.js";
import type { SessionStateCursor } from "#execution/session/state-cursor.js";
import {
  handleWorkflowToolRunMessage,
  isAppliedRunMessage,
  takeLeadingAppliedRunMessages,
  withdrawOutcomeRunQuestions,
} from "#execution/session/workflow-tool-run.js";
import type {
  AppliedRunMessage,
  ApplyRunMessagesInput,
  ApplyRunMessagesResult,
} from "#hosts/workflow/tools/apply-run-messages.js";
import {
  isAgentSessionMessage,
  runMessageBatchBudget,
  type WorkflowToolRunMessage,
} from "#execution/tools/workflow/messages.js";
import {
  activeWorkflowRunCallIds,
  hasWorkingDetachedTasks,
  isContinuationWakeMessage,
  toContinuationWake,
  workingDetachedWorkflowTasks,
  type WorkflowToolWakeMessage,
} from "#execution/tools/workflow/continuation-state.js";
import type { WorkflowWorkCancellationInput } from "#execution/tools/workflow/cancel-work.js";
import type { TurnPause } from "#execution/session/pending-turn-state.js";
import type {
  RefreshChannelStatusInput,
  RefreshChannelStatusResult,
} from "#execution/session/status-keepalive-step.js";
import type {
  SuspendedStatusKeepalive,
  TurnOutcome,
  TurnStepInput,
  TurnStepPayload,
  TurnStepResult,
} from "#execution/session/turn-step-types.js";
import { exhaustedStepError } from "#execution/workflow-errors.js";
import { isObject, readNonEmptyString } from "#shared/guards.js";
import { ActiveTurn } from "#execution/session/active-turn.js";
import type { TurnControl } from "#execution/session/turn-control.js";
import { nextTaskHold } from "#kernel/session-state.js";

export function hasDelegatedCallerContext(serializedContext: Record<string, unknown>): boolean {
  if (earlierRemoteCaller(serializedContext) !== undefined) return false;
  if (serializedContext["eve.sessionCallback"] !== undefined) return true;
  const channel = serializedContext["eve.channel"];
  return (
    typeof channel === "object" && channel !== null && Reflect.get(channel, "kind") === "subagent"
  );
}

function earlierRemoteCaller(serializedContext: Record<string, unknown>): number | undefined {
  const version = serializedContext[EARLIER_REMOTE_CALLER_CONTEXT_KEY_NAME];
  return typeof version === "number" ? version : undefined;
}

const NO_INPUT_CAPABILITY_ERROR_MESSAGE =
  "This session cannot request human input, so it cannot wait for a tool approval or question. " +
  "Configure unattended tools with an approval policy that does not require human input.";

export interface SessionTurnHost {
  runTurnStep(input: TurnStepInput): Promise<TurnStepResult>;
  applyRunMessages(input: ApplyRunMessagesInput): Promise<ApplyRunMessagesResult>;
  cancelWork?(
    input: SessionStepInput & WorkflowWorkCancellationInput,
  ): Promise<SessionStateTransition>;
  expireInteractions?(
    input: SessionStepInput & { readonly now?: number; readonly relayedOnly?: boolean },
  ): Promise<SessionStateTransition>;
  retireIdleTasks?(input: SessionStepInput): Promise<SessionStateTransition>;
  refreshChannelStatus?(
    input: RefreshChannelStatusInput,
  ): Promise<WithSessionStateDelta<RefreshChannelStatusResult>>;
  until(at: number, signal?: AbortSignal): Promise<void>;
  now?(): number;
}

const INTERACTION_EXPIRY_TIMER = "eve:interaction-expiry";
const STATUS_KEEPALIVE_TIMER_ID = "__eve_status_keepalive__";

export interface SessionExecutionInput {
  readonly capabilities?: SessionCapabilities;
  readonly cursor: SessionStateCursor;
  readonly host: SessionTurnHost;
  readonly inbox: SessionInboxReader;
  readonly queue: SessionInputQueue;
  readonly sessionId: string;
  readonly emitData?: (
    data: import("#protocol/session-events/families/data.js").DataEmittedData,
  ) => Promise<void>;
}

function wakeTaskHold(state: DurableSessionState): DurableSessionState {
  const { session } = state.snapshot;
  const hold = nextTaskHold.read(session.state);
  if (hold === undefined) return state;
  return {
    ...state,
    snapshot: {
      session: { ...session, state: nextTaskHold.write(session.state, { ...hold, woke: true }) },
    },
  };
}

type TaskWake = { readonly taskWake: true; readonly input: TurnStepPayload | undefined };

export class SessionExecution {
  private readonly input: SessionExecutionInput;
  private observedHandoverAttemptKey: string | undefined;

  constructor(input: SessionExecutionInput) {
    this.input = input;
  }

  get cursor(): SessionStateCursor {
    return this.input.cursor;
  }

  async runTurn(
    delivery: TurnStepPayload | undefined,
    options: {
      readonly caller?: TurnCaller;
      readonly control?: TurnControl;
    } = {},
  ): Promise<TurnOutcome> {
    const { cursor } = this.input;
    const starts = isBetweenTurns(storedProjection(cursor.sessionState.snapshot.session.state));
    const turn = new ActiveTurn(
      this.input,
      {
        caller: options.caller,
        control: delivery?.control !== undefined,
        principal: resolveTurnPrincipal(starts ? delivery : undefined, cursor.serializedContext),
      },
      options.control,
    );
    try {
      await turn.admitWaiting();
      const outcome = await this.runTurnSteps(turn, delivery);
      await this.handleBoundaryMessages(turn.takeBoundaryMessages(), outcome.kind === "done");
      if (outcome.kind === "park" && outcome.settled !== undefined) {
        await this.cancelWorkingTasks("turn-ended");
      }
      return {
        ...outcome,
        ...(turn.caller !== undefined && { caller: turn.caller }),
        ...(turn.compacted && { compacted: true }),
      };
    } finally {
      turn.dispose();
    }
  }

  async cancelWorkingTasks(
    reason: "turn-cancelled" | "turn-ended",
    options: { readonly turnCalls?: boolean } = {},
  ): Promise<void> {
    const { cursor, host } = this.input;
    if (host.cancelWork === undefined) return;
    const state = cursor.sessionState.snapshot.session.state;
    const taskIds = workingDetachedWorkflowTasks(state).map((task) => task.taskId);
    const turnCalls = options.turnCalls === true && activeWorkflowRunCallIds(state).length > 0;
    if (taskIds.length === 0 && !turnCalls) return;
    await cursor.advance((current) => host.cancelWork!({ ...current, reason, taskIds, turnCalls }));
  }

  private async handleBoundaryMessages(
    messages: readonly WorkflowToolRunMessage[],
    ending = false,
    turn?: ActiveTurn,
  ): Promise<void> {
    let applied: AppliedRunMessage[] = [];
    for (const message of messages) {
      if (isContinuationWakeMessage(message)) continue;
      if (!isAppliedRunMessage(message)) {
        await this.applyRunMessages(applied, turn);
        applied = [];
        await handleWorkflowToolRunMessage({ cursor: this.input.cursor, message });
      } else if (!ending || !isAgentSessionMessage(message)) {
        applied.push(message);
      }
    }
    await this.applyRunMessages(applied, turn);
  }

  private async applyRunMessages(
    messages: readonly AppliedRunMessage[],
    turn?: ActiveTurn,
  ): Promise<void> {
    if (messages.length === 0) return;
    const { cancelled } = await this.input.cursor.advance((state) =>
      this.input.host.applyRunMessages({ ...state, canCancelTurn: turn !== undefined, messages }),
    );
    if (cancelled || pendingSessionEnd(this.input.cursor.serializedContext) !== undefined) {
      turn?.abort();
    }
  }

  private async prepareContinuationWakes(
    messages: readonly WorkflowToolWakeMessage[],
  ): Promise<TurnStepPayload["continuationWakes"]> {
    if (messages.length === 0) return undefined;
    await withdrawOutcomeRunQuestions(this.input.cursor, messages);
    return messages.map(toContinuationWake);
  }

  private async runTurnSteps(
    turn: ActiveTurn,
    delivery: TurnStepPayload | undefined,
  ): Promise<TurnOutcome> {
    let nextStepInput: TurnStepPayload | TaskWake | undefined = delivery;
    let bindCaller = turn.caller;

    while (true) {
      const { cursor } = this.input;
      const caller = bindCaller;
      bindCaller = undefined;
      const observation = this.input.inbox.handoverObservation;
      const handover =
        observation?.attemptKey === this.observedHandoverAttemptKey ? undefined : observation;
      const stepInput = nextStepInput;
      const taskWake = stepInput !== undefined && "taskWake" in stepInput;
      const result = await cursor.advanceWithHistory((state) => {
        const run = (recover?: TurnStepInput["recover"]) =>
          this.input.host.runTurnStep({
            ...state,
            handover,
            abortSignal: turn.signal,
            caller,
            input: taskWake ? stepInput.input : stepInput,
            sessionState: taskWake ? wakeTaskHold(state.sessionState) : state.sessionState,
            recover,
            steeringSignal: turn.steeringSignal,
          });
        return run().catch((error: unknown) => {
          const thrown = exhaustedStepError(error);
          const name = isObject(thrown) ? readNonEmptyString(thrown.name) : undefined;
          return run({
            error: name === undefined ? {} : { name },
            ...(turn.signal.aborted && { stopped: true as const }),
          });
        });
      });
      if (handover !== undefined) this.observedHandoverAttemptKey = handover.attemptKey;
      if (result.compacted === true) turn.compacted = true;

      const stepAdmission = this.input.queue.nextAdmission;
      const settles = result.action === "parked" && result.settled !== undefined;
      await turn.admitBoundary(settles);
      const ending = result.action === "done";
      await this.handleBoundaryMessages(
        turn.takeBoundaryMessages(),
        ending,
        ending ? undefined : turn,
      );

      if (result.action === "cancelled") return await this.finishCancelledTurn(turn);
      if (
        !settles &&
        result.action !== "done" &&
        !isBetweenTurns(storedProjection(cursor.sessionState.snapshot.session.state)) &&
        pendingSessionEnd(cursor.serializedContext) !== undefined
      ) {
        return await this.finishCancelledTurn(turn);
      }
      if (!settles && turn.signal.aborted) {
        return await this.finishCancelledTurn(turn);
      }

      switch (result.action) {
        case "done":
          await this.drainContinuationWakes(turn);
          return {
            isError: result.isError,
            kind: "done",
            output: result.output ?? "",
            usage: result.usage,
            usageDelta: result.usageDelta,
          };
        case "parked": {
          if (!settles) {
            const trailingWakes = await this.prepareContinuationWakes(turn.takeContinuationWakes());
            if (trailingWakes !== undefined) {
              nextStepInput = { continuationWakes: trailingWakes };
              continue;
            }
          } else {
            await this.drainContinuationWakes(turn);
          }
          return { kind: "park", settled: result.settled };
        }
        case "paused": {
          const resumed = await this.resume(turn, result, stepAdmission);
          if (resumed === "cancelled") return await this.finishCancelledTurn(turn);
          nextStepInput = resumed;
          continue;
        }
        case "continue": {
          const continuationWakes = await this.prepareContinuationWakes(
            turn.takeContinuationWakes(),
          );
          nextStepInput = this.withSteering(turn, {
            ...(continuationWakes !== undefined && { continuationWakes }),
          });
          continue;
        }
      }
    }
  }

  private withSteering(
    turn: ActiveTurn,
    input: Omit<TurnStepPayload, "context" | "delivery">,
  ): TurnStepPayload | undefined {
    const steering = turn.takeSteering();
    if (
      steering === undefined &&
      input.runtimeResults === undefined &&
      input.continuationWakes === undefined &&
      input.continuationWake === undefined
    ) {
      return undefined;
    }
    return { ...input, ...steering };
  }

  private async resume(
    turn: ActiveTurn,
    paused: TurnPause & { readonly statusKeepalive?: SuspendedStatusKeepalive },
    heldSince: number,
  ): Promise<TurnStepPayload | TaskWake | undefined | "cancelled"> {
    const earlierCaller = earlierRemoteCaller(this.input.cursor.serializedContext);
    if (paused.on === "interaction" && earlierCaller !== undefined) {
      throw new Error(formatEarlierRemoteCallerInputError(earlierCaller));
    }
    if (
      paused.on === "interaction" &&
      paused.requestIds.length > 0 &&
      turnCapabilities(
        this.input.capabilities,
        readSerializedSessionSchedule(this.input.cursor.serializedContext),
      )?.requestInput !== true &&
      !hasDelegatedCallerContext(this.input.cursor.serializedContext)
    ) {
      throw new Error(NO_INPUT_CAPABILITY_ERROR_MESSAGE);
    }
    const pendingInteraction =
      paused.on === "interaction"
        ? { attemptIds: new Set(paused.attemptIds), requestIds: new Set(paused.requestIds) }
        : undefined;
    const pauseAbort = new AbortController();
    const CONTINUATION_WAKE_ID = "__continuation_wake__";
    const continuationWakeAt = paused.wakeAt;
    let continuationTimer: Promise<string> | undefined =
      continuationWakeAt !== undefined
        ? this.input.host
            .until(continuationWakeAt, pauseAbort.signal)
            .then(() => CONTINUATION_WAKE_ID)
        : undefined;
    let expiryTarget: number | undefined;
    let expiryAbort: AbortController | undefined;
    let expiryTimer: Promise<string> | undefined;
    const clearExpiryTimer = () => {
      expiryAbort?.abort();
      expiryAbort = undefined;
      expiryTarget = undefined;
      expiryTimer = undefined;
    };
    const currentInteractionWakeAt = (): number | undefined => {
      if (this.input.host.expireInteractions === undefined) return undefined;
      const { state } = readDurableSession(this.input.cursor.sessionState);
      const projection = storedProjection(state);
      const workflowAskIds = [...readHitlState(state).relays]
        .filter(([, route]) => route.workflowAsk !== undefined)
        .map(([requestId]) => requestId);
      if (paused.on === "interaction") {
        if (workflowAskIds.length === 0) return undefined;
        const admitted = new Set(
          Object.values(projection.view.responses)
            .filter((response) => response.status === "admitted")
            .map((response) => response.interactionId),
        );
        let earliest: number | undefined;
        for (const id of workflowAskIds) {
          if (admitted.has(id)) continue;
          const row = projection.view.interactions[id];
          if (row?.status !== "open") continue;
          const ms = parseInteractionExpiresAt(row.request.expiresAt);
          if (ms !== undefined && (earliest === undefined || ms < earliest)) earliest = ms;
        }
        return earliest;
      }
      if (paused.on !== "continuations" && paused.on !== "tasks") return undefined;
      const view = sessionView(projection, state);
      const expirableOwnIds = new Set(
        [...ownOpenRequestIds(view)].filter((id) => {
          const kind = projection.view.interactions[id]?.request.kind;
          return kind === "approval" || kind === "question";
        }),
      );
      return earliestInteractionDeadline(projection.view, expirableOwnIds, workflowAskIds);
    };
    const keepalive =
      (paused.on === "continuations" || paused.on === "tasks") &&
      paused.statusKeepalive !== undefined &&
      this.input.host.refreshChannelStatus !== undefined
        ? paused.statusKeepalive
        : undefined;
    let keepaliveRefreshes = 0;
    let keepaliveTimer: Promise<string> | undefined;
    let interrupted = false;
    try {
      while (true) {
        if (
          turn.signal.aborted ||
          pendingSessionEnd(this.input.cursor.serializedContext) !== undefined
        ) {
          turn.abort();
          return "cancelled";
        }
        if (pendingInteraction !== undefined) {
          const callbacks = this.input.queue.takeAuthorizations(pendingInteraction.attemptIds);
          if (callbacks !== undefined)
            return { delivery: { kind: "deliver", payloads: callbacks } };
          const answer = await turn.takeAnswers(pendingInteraction.requestIds);
          if (answer !== undefined) return answer;
          const steering = turn.takeSteering({ heldSince });
          if (steering !== undefined) return steering;
        }
        if (paused.on === "continuations" || paused.on === "tasks") {
          const applied = turn.takeAppliedRunMessages();
          if (applied.length > 0) {
            await this.applyRunMessages(applied, turn);
            continue;
          }
          const readyWakes = await this.prepareContinuationWakes(turn.takeContinuationWakes());
          if (readyWakes !== undefined) {
            return this.withSteering(turn, { continuationWakes: readyWakes });
          }
        }
        if (paused.on === "tasks") {
          const state = this.input.cursor.sessionState.snapshot.session.state;
          if (!hasWorkingDetachedTasks(state)) {
            return { taskWake: true, input: this.withSteering(turn, {}) };
          }
          if (interrupted) {
            const steering = turn.takeSteering();
            if (steering !== undefined) return steering;
          }
        }

        const wakeAt = currentInteractionWakeAt();
        if (wakeAt === undefined) {
          clearExpiryTimer();
        } else if (wakeAt !== expiryTarget) {
          clearExpiryTimer();
          expiryTarget = wakeAt;
          expiryAbort = new AbortController();
          expiryTimer = this.input.host
            .until(wakeAt, expiryAbort.signal)
            .then(() => INTERACTION_EXPIRY_TIMER);
        }

        if (keepalive !== undefined) {
          if (turn.awaitsPerson || keepaliveRefreshes >= keepalive.maxRefreshes) {
            keepaliveTimer = undefined;
          } else {
            const first = keepaliveRefreshes === 0 ? keepalive.firstRefreshMs : undefined;
            keepaliveTimer ??= this.input.host
              .until(Date.now() + (first ?? keepalive.intervalMs), pauseAbort.signal)
              .then(() => STATUS_KEEPALIVE_TIMER_ID);
          }
        }
        const timers = [
          ...(continuationTimer !== undefined ? [continuationTimer] : []),
          ...(expiryTimer !== undefined ? [expiryTimer] : []),
          ...(keepaliveTimer !== undefined ? [keepaliveTimer] : []),
        ];
        const next = await turn.nextRuntimeEvent(timers);
        if (next === "cancelled") return next;
        switch (next.kind) {
          case "steering":
            if (paused.on === "continuations") {
              const continuationWakes = await this.prepareContinuationWakes(
                turn.takeContinuationWakes(),
              );
              const steering = turn.takeSteering() ?? this.withSteering(turn, {});
              return {
                ...(continuationWakes !== undefined && { continuationWakes }),
                ...steering,
              };
            }
            interrupted = true;
            continue;
          case "timeout":
            if (next.callId === CONTINUATION_WAKE_ID) {
              continuationTimer = undefined;
              return this.withSteering(turn, {});
            }
            if (next.callId === INTERACTION_EXPIRY_TIMER) {
              const firedAt = expiryTarget;
              clearExpiryTimer();
              if (this.input.host.expireInteractions !== undefined) {
                const now = Math.max(this.input.host.now?.() ?? Date.now(), firedAt ?? 0);
                await this.input.cursor.advance((state) =>
                  this.input.host.expireInteractions!({
                    ...state,
                    now,
                    ...(paused.on === "interaction" && { relayedOnly: true }),
                  }),
                );
              }
              continue;
            }
            if (next.callId === STATUS_KEEPALIVE_TIMER_ID) {
              keepaliveTimer = undefined;
              keepaliveRefreshes += 1;
              if (keepalive !== undefined && !turn.awaitsPerson) {
                const refreshed = await this.input.cursor
                  .advance(({ serializedContext, sessionState }) =>
                    this.input.host.refreshChannelStatus!({ serializedContext, sessionState }),
                  )
                  .catch(() => ({ active: false }));
                if (!refreshed.active) keepaliveRefreshes = keepalive.maxRefreshes;
              }
              continue;
            }
            continue;
          case "runtime-action-result":
            continue;
          case "workflow": {
            if (isContinuationWakeMessage(next.message)) {
              const admits = runMessageBatchBudget();
              admits(next.message);
              const batch = [next.message, ...turn.takeLeadingContinuationWakes(admits)];
              const continuationWakes = await this.prepareContinuationWakes(batch);
              if (continuationWakes !== undefined) {
                return this.withSteering(turn, { continuationWakes });
              }
              continue;
            }
            await this.handleWorkflowMessage(next.message, turn);
            continue;
          }
          case "input":
            continue;
        }
      }
    } finally {
      clearExpiryTimer();
      pauseAbort.abort();
    }
  }

  async handleWorkflowMessage(message: WorkflowToolRunMessage, turn?: ActiveTurn): Promise<void> {
    if (isContinuationWakeMessage(message)) return;
    if (isAppliedRunMessage(message)) {
      const following =
        turn?.takeAppliedRunMessages() ?? takeLeadingAppliedRunMessages(this.input.inbox);
      await this.applyRunMessages([message, ...following], turn);
      return;
    }
    await handleWorkflowToolRunMessage({
      cursor: this.input.cursor,
      message,
    });
  }

  async cancelTurnWork(): Promise<void> {
    await this.cancelWorkingTasks("turn-cancelled", { turnCalls: true });
  }

  private async drainContinuationWakes(turn: ActiveTurn): Promise<void> {
    const cursor = this.input.cursor;
    for (let i = 0; i < 64; i += 1) {
      const wakes = await this.prepareContinuationWakes(turn.takeContinuationWakes());
      if (wakes === undefined) break;
      await cursor.advanceWithHistory((state) =>
        this.input.host.runTurnStep({
          ...state,
          ...(!turn.signal.aborted && { abortSignal: turn.signal }),
          input: { continuationWakes: wakes },
          steeringSignal: turn.steeringSignal,
        }),
      );
    }
  }

  private async finishCancelledTurn(turn: ActiveTurn): Promise<TurnOutcome> {
    await this.handleBoundaryMessages(turn.takeBoundaryMessages(isAgentSessionMessage));
    await this.cancelTurnWork();
    const by = turn.cancelledBy;
    return by === undefined
      ? { cancelled: true, kind: "park" }
      : { cancelled: true, cancelledBy: controlDeliveryOf(by), kind: "park" };
  }
}
