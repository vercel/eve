import type { DeliverHookPayload, SessionCapabilities, TurnCaller } from "#channel/types.js";
import { EARLIER_REMOTE_CALLER_CONTEXT_KEY_NAME } from "#context/key-names.js";
import { pendingSessionEnd } from "#definitions/continuation.js";
import type {
  CoordinationDispatchInput,
  CoordinationDispatchResult,
} from "#execution/coordination-dispatch-shared.js";
import { publishDispatchedCallsStep } from "#execution/coordination-dispatch-step.js";
import { readDurableSession } from "#execution/durable-session-read.js";
import type { DurableSessionState } from "#execution/durable-session-store.js";
import { mapHeldAnswersStep } from "#execution/proxied-deliver-step.js";
import { routeDeliverToChildren } from "#execution/route-child-delivery.js";
import {
  sessionCommandHookToken,
  sessionInboxHookToken,
} from "#execution/session-inbox/address.js";
import type {
  SessionInboxHandle,
  SessionInboxPayload,
  SessionInboxReader,
} from "#execution/session-inbox/inbox.js";
import { decodeSessionInboxPayload } from "#execution/session-inbox/protocol.js";
import {
  handleWorkflowToolRunMessage,
  isAppliedRunMessage,
  takeLeadingAppliedRunMessages,
} from "#execution/session-workflow-tool-run.js";
import { controlDeliveryOf } from "#execution/session/control-delivery.js";
import type { WorkflowEntryResult } from "#execution/session/entry-input.js";
import { finalizeSession, type SessionTerminalOutcome } from "#execution/session/finalization.js";
import type { SessionHandoff } from "#execution/session/handoff.js";
import { stopIdleSessionSandboxStep } from "#execution/session/idle-sandbox-step.js";
import {
  SessionInputQueue,
  isSteeringDelivery,
  isSteeringMessage,
  type ControlOrigin,
  type SteeringOptions,
  type SteeringTurn,
} from "#execution/session/input-queue.js";
import {
  admitSessionInboxPayload,
  nextTurnDelivery,
  type NextTurnInstruction,
} from "#execution/session/next-input.js";
import type { TurnPause } from "#execution/session/pending-turn-state.js";
import { prewarmSessionStep } from "#execution/session/prewarm-step.js";
import { resolveTurnPrincipal } from "#execution/session/principal.js";
import { routeSelectedDelivery } from "#execution/session/route-selected-delivery.js";
import { settleControlDeliveryStep } from "#execution/session/settle-control-delivery-step.js";
import { SessionStateCursor } from "#execution/session/state-cursor.js";
import type { WithSessionStateDelta } from "#execution/session/state-delta.js";
import { startTaskToolCallsStep } from "#execution/session/task-tool-tracing-step.js";
import type { SessionTimeoutControl } from "#execution/session/timeout-control.js";
import {
  createTurnControl,
  nextTurnControl,
  type TurnControl,
} from "#execution/session/turn-control.js";
import type {
  RuntimeActionResultStepInput,
  TurnOutcome,
  TurnStepInput,
  TurnStepPayload,
  TurnStepResult,
} from "#execution/session/turn-step-types.js";
import { settleCancelledTurnStep } from "#execution/settle-cancelled-turn-step.js";
import { taskToolResult, type TaskToolCall } from "#execution/tasks/calls.js";
import { renderTaskWaitResult } from "#execution/tasks/render.js";
import {
  answerTaskCancel,
  cancelWorkingTasks,
  sessionTaskTable,
} from "#execution/tasks/session.js";
import { taskWaitResult, workingTasks } from "#execution/tasks/table.js";
import { runServingToolStubs, type ToolStubHost } from "#execution/tool-stub-host.js";
import type {
  AppliedRunMessage,
  ApplyRunMessagesInput,
  ApplyRunMessagesResult,
} from "#execution/tools/workflow/apply-run-messages.js";
import { interruptWorkflowToolRun } from "#execution/tools/workflow/interrupt.js";
import {
  isAgentSessionMessage,
  runMessageBatchBudget,
  type WorkflowToolRunMessage,
} from "#execution/tools/workflow/messages.js";
import { exhaustedStepError } from "#execution/workflow-errors.js";
import type { ControlSettlement } from "#harness/facts.js";
import {
  coalesceDeliveries,
  selectDeliveryPayloads,
  type HarnessModelMessage,
} from "#harness/messages.js";
import {
  activeTurnId,
  isBetweenTurns,
  storedProjection,
  turnPosition,
} from "#harness/session-machine/view.js";
import { TurnCancelledError } from "#harness/turn-cancellation.js";
import type { ControlDelivery } from "#harness/types.js";
import {
  findBlockingWorkflowToolRun,
  isInboxToolResultFromRecordedWorkflowToolRun,
} from "#harness/workflow-tool-runs.js";
import { formatEarlierRemoteCallerInputError } from "#protocol/remote-agent-protocol.js";
import { turnCoordinates } from "#protocol/session-projection.js";
import { openRequests, openSignIns } from "#protocol/session-projection/reader.js";
import { TASK_WAIT_TOOL_NAME } from "#protocol/task-tools.js";
import { resolveRuntimeActionResultsForCallIds } from "#runtime/actions/results.js";
import type { SandboxRunning } from "#sandbox/state.js";
import type { RuntimeActionResult } from "#shared/action-types.js";
import type { AgentWorkflowRetentionDefinition } from "#shared/agent-definition.js";
import { answersDeliveryId } from "#shared/answers-delivery-id.js";
import { isObject, readNonEmptyString } from "#shared/guards.js";
import type { TokenUsage } from "#shared/token-usage.js";
import {
  notifyCancelledTaskCallerStep,
  notifyTurnCallerStep,
  resolveInitialTurnCallerStep,
} from "#subagents/parent-notification.js";
import { STUB_CONTEXT_KEY, type StubScope } from "#tool-stubs/types.js";

function createSafeOuterWorkflowError(): Error {
  const error = new Error("Agent workflow failed. Inspect the private session trace for details.");
  error.name = "EveWorkflowFailure";
  return error;
}

export type SessionAnchor =
  | {
      readonly kind: "self";
      readonly notify?: (result: WorkflowEntryResult) => Promise<void>;
    }
  | {
      readonly kind: "successor";
      readonly notify: (result: WorkflowEntryResult) => Promise<void>;
    };

export type SessionStart =
  | { readonly kind: "turn"; readonly input: DeliverHookPayload | undefined }
  | { readonly kind: "first-message" }
  | { readonly kind: "parked" };

export interface SessionBoot {
  readonly admittedDeliveryKeys: readonly string[];
  readonly anchor: SessionAnchor;
  readonly caller: TurnCaller | undefined;
  readonly capabilities?: SessionCapabilities;
  readonly compactFirst?: boolean;
  readonly deploymentId: string;
  readonly history: HarnessModelMessage[];
  readonly initialTurnControl?: TurnControl;
  readonly start: SessionStart;
  readonly retention?: AgentWorkflowRetentionDefinition;
  readonly serializedContext: Record<string, unknown>;
  readonly sessionId: string;
  readonly sessionState: DurableSessionState;
  readonly sessionTimeoutControl?: SessionTimeoutControl;
  readonly sessionTimeoutMs: number | false;
  readonly sessionWritable: WritableStream<Uint8Array>;
}

type SessionLoopOutcome =
  | { readonly kind: "terminal"; readonly outcome: SessionTerminalOutcome }
  | { readonly kind: "transferred" };

type SessionActionResult =
  | { readonly action: TurnOutcome; readonly kind: "action" }
  | SessionLoopOutcome;

interface SessionProgress {
  caller: TurnCaller | undefined;
  turnId?: string;
}

export type SessionMoves = Pick<
  SessionHandoff,
  | "adoptTakeover"
  | "awaitAnchoredResult"
  | "disposeAnchor"
  | "tryCompactionTransfer"
  | "tryPrewarmTransfer"
  | "tryTransfer"
>;

const RETAINED: SessionMoves = {
  adoptTakeover: async () => {
    throw new Error("A session its host keeps in one place can't be taken over.");
  },
  awaitAnchoredResult: async () => {
    throw new Error("A session its host keeps in one place never moves, so nothing anchors it.");
  },
  disposeAnchor: async () => {},
  tryCompactionTransfer: async () => ({ kind: "retained", reason: "same-deployment" }),
  tryPrewarmTransfer: async () => ({ kind: "retained", reason: "same-deployment" }),
  tryTransfer: async () => ({ kind: "retained", reason: "same-deployment" }),
};

export interface SessionHost extends SessionTurnHost {
  readonly moves?: SessionMoves;
  readonly toolStubs?: ToolStubHost;
}

export async function runPreparedSession(
  boot: SessionBoot,
  inbox: SessionInboxHandle,
  host: SessionHost,
): Promise<WorkflowEntryResult> {
  const scope = boot.serializedContext[STUB_CONTEXT_KEY] as StubScope | undefined;
  if (scope !== undefined && scope.rootSessionId === undefined) {
    boot.serializedContext[STUB_CONTEXT_KEY] = { ...scope, rootSessionId: boot.sessionId };
  }
  const cursor = new SessionStateCursor({
    history: boot.history,
    inbox,
    sessionWritable: boot.sessionWritable,
    serializedContext: boot.serializedContext,
    sessionState: boot.sessionState,
  });
  const progress: SessionProgress = { caller: boot.caller };
  const handoff = host.moves ?? RETAINED;
  let result: WorkflowEntryResult = { output: "", isError: true };
  let loop: SessionLoopOutcome | undefined;
  let finalizing = false;
  try {
    result = await runServingToolStubs(host.toolStubs, scope, boot.sessionId, async () => {
      try {
        loop = await runSessionLoop(boot, { cursor, host, inbox, progress });
      } finally {
        await inbox.dispose();
      }
      if (loop.kind === "transferred") {
        if (boot.anchor.kind !== "self") return { output: "" };
        result = await handoff.awaitAnchoredResult();
        return result;
      }
      finalizing = true;
      result = await finalizeSession(loop.outcome, {
        caller: progress.caller,
        cursor,
        sessionWritable: boot.sessionWritable,
      });
      return result;
    });
    return result;
  } catch (error) {
    if (!finalizing) {
      await finalizeSession(
        { error, kind: "failed", turnId: progress.turnId },
        { caller: progress.caller, cursor, sessionWritable: boot.sessionWritable },
      );
    }
    throw createSafeOuterWorkflowError();
  } finally {
    await inbox.dispose();
    await reportResultToAnchor(boot, result, handoff, loop);
  }
}

export async function failSession(input: {
  readonly error: unknown;
  readonly serializedContext: Record<string, unknown>;
  readonly sessionId: string;
  readonly sessionState: DurableSessionState | undefined;
  readonly sessionWritable: WritableStream<Uint8Array>;
}): Promise<never> {
  let caller: TurnCaller | undefined;
  try {
    caller = await resolveInitialTurnCallerStep({ serializedContext: input.serializedContext });
  } catch {}
  await finalizeSession(
    { error: input.error, kind: "failed" },
    {
      caller,
      cursor: {
        serializedContext: input.serializedContext,
        sessionState: input.sessionState,
      },
      sessionWritable: input.sessionWritable,
    },
  );
  throw createSafeOuterWorkflowError();
}

async function reportResultToAnchor(
  boot: SessionBoot,
  result: WorkflowEntryResult,
  handoff: SessionMoves,
  loop: SessionLoopOutcome | undefined,
): Promise<void> {
  switch (boot.anchor.kind) {
    case "self":
      await handoff.disposeAnchor();
      await boot.anchor.notify?.(result);
      return;
    case "successor":
      if (loop?.kind === "transferred") return;
      await boot.anchor.notify(result);
      return;
  }
}

async function runSessionLoop(
  boot: SessionBoot,
  deps: {
    readonly cursor: SessionStateCursor;
    readonly host: SessionHost;
    readonly inbox: SessionInboxHandle;
    readonly progress: SessionProgress;
  },
): Promise<SessionLoopOutcome> {
  const { cursor, host, inbox, progress } = deps;
  const handoff = host.moves ?? RETAINED;
  const queue = new SessionInputQueue(boot.admittedDeliveryKeys);
  const execution = new SessionExecution({
    capabilities: boot.capabilities,
    cursor,
    host,
    inbox,
    queue,
    sessionId: boot.sessionId,
  });
  const sessionTimeout = boot.sessionTimeoutControl;
  let prewarming: Promise<void> = Promise.resolve();
  let prewarmSettled = true;
  let awaitingFirstInput = false;
  const unstarted: ControlSettlement[] = [];
  const started = () =>
    storedProjection(cursor.sessionState.snapshot.session.state).view.session.status !== "new";
  const ignore = async (settlement: ControlSettlement): Promise<void> => {
    if (!started()) {
      unstarted.push(settlement);
      return;
    }
    await cursor.advance((state) => settleControlDeliveryStep({ ...state, settlement }));
  };
  const settleUnstarted = async (): Promise<void> => {
    if (!started()) return;
    for (const settlement of unstarted.splice(0))
      await cursor.advance((state) => settleControlDeliveryStep({ ...state, settlement }));
  };
  const expired = (control?: ControlDelivery): SessionTerminalOutcome => ({
    kind: "expired",
    ...(control && { control }),
    ...(unstarted.length > 0 && { settles: unstarted.splice(0) }),
  });
  const hookEnded = (
    hook: string,
    turn?: Pick<
      Extract<SessionTerminalOutcome, { readonly kind: "ended" }>,
      "cancelled" | "settled"
    >,
  ): SessionTerminalOutcome => ({
    cause: { hook },
    kind: "ended",
    ...(turn?.cancelled !== undefined && { cancelled: turn.cancelled }),
    ...(turn?.settled !== undefined && { settled: turn.settled }),
    ...(unstarted.length > 0 && { settles: unstarted.splice(0) }),
  });

  let prewarmedSandbox: SandboxRunning | undefined;
  let idleWindow: Promise<void> | "attempted" | undefined;
  const sandboxMayBeRunning = (): SandboxRunning | undefined =>
    readDurableSession(cursor.sessionState).sandboxState?.running ?? prewarmedSandbox;
  const sessionBusy = (): boolean =>
    queue.pendingCount > 0 ||
    workingTasks(sessionTaskTable(cursor)).length > 0 ||
    !isBetweenTurns(storedProjection(cursor.sessionState.snapshot.session.state));
  const beforeInbox = async (other: Promise<unknown>): Promise<boolean> =>
    await Promise.race([inbox.whenPending().then(() => false), other.then(() => true)]);
  const stopSandboxOnceIdle = async (): Promise<void> => {
    while (!inbox.hasPending()) {
      if (!prewarmSettled) {
        if (!(await beforeInbox(prewarming))) return;
        continue;
      }
      const running = sandboxMayBeRunning();
      if (running === undefined) idleWindow = undefined;
      if (running === undefined || idleWindow === "attempted" || sessionBusy()) return;
      if (inbox.awaitingHandover) {
        if (!(await beforeInbox(inbox.whenHandoverSettled()))) return;
        continue;
      }
      if (running.idleTimeoutMs > 0) {
        idleWindow ??= host.until(Date.now() + running.idleTimeoutMs);
        if (!(await beforeInbox(idleWindow)) || inbox.hasPending()) return;
      }
      idleWindow = "attempted";
      prewarmedSandbox = undefined;
      await cursor
        .advance(({ serializedContext, sessionState }) =>
          stopIdleSessionSandboxStep({ serializedContext, sessionState }),
        )
        .catch(() => undefined);
      return;
    }
  };

  const nextParkedActivity = async (): Promise<
    | Exclude<NextTurnInstruction, { kind: "workflow" | "cancel-working-tasks" | "prewarm" }>
    | { readonly kind: "transferred" }
  > => {
    while (true) {
      const next = await nextTurnDelivery({
        cursor,
        hasWorkingTasks: () => workingTasks(sessionTaskTable(cursor)).length > 0,
        ignore,
        inbox,
        queue,
        whileWaiting: stopSandboxOnceIdle,
      });
      if (next.kind === "prewarm") {
        if (
          prewarmSettled &&
          progress.caller === undefined &&
          workingTasks(sessionTaskTable(cursor)).length === 0 &&
          queue.pendingCount === 0 &&
          !inbox.hasPending()
        ) {
          const deadline = sessionTimeout?.getDeadline();
          const result = await handoff.tryPrewarmTransfer(
            transferState(),
            next.targetDeploymentId,
            deadline,
          );
          if (result.kind === "transferred") return result;
        }
        continue;
      }
      if (next.kind === "workflow") {
        await execution.handleWorkflowMessage(next.message);
        continue;
      }
      if (next.kind === "cancel-working-tasks") {
        await cancelWorkingTasks(cursor, "turn-cancelled");
        if (next.origin !== undefined) {
          const control = controlDeliveryOf(next.origin);
          await cursor.advance((state) =>
            settleControlDeliveryStep({
              ...state,
              settlement: { control, outcome: "applied", source: "cancel" },
            }),
          );
        }
        continue;
      }
      if (next.kind === "expired" && sessionTimeout !== undefined) {
        if (queue.pendingCount > 0 || inbox.hasPending()) sessionTimeout.recordActivity();
        if ((await sessionTimeout.handleTimerElapsed()) === "extended") continue;
      }
      return next;
    }
  };

  let turnControl =
    boot.initialTurnControl ?? (boot.anchor.kind === "self" ? createTurnControl() : undefined);
  let compactionHandoffDue = false;
  const runTurn = async (payload: TurnStepPayload | undefined): Promise<TurnOutcome> => {
    const caller = progress.caller;
    const control = turnControl;
    turnControl = undefined;
    idleWindow = undefined;
    progress.turnId =
      payload?.control === undefined
        ? turnCoordinates(storedProjection(cursor.sessionState.snapshot.session.state)).turnId
        : undefined;
    const outcome = await execution.runTurn(payload, { caller, control });
    if (control !== undefined) turnControl ??= nextTurnControl(control);
    progress.turnId = undefined;
    sessionTimeout?.recordActivity();
    if (outcome.caller !== undefined) progress.caller = outcome.caller;
    if (outcome.compacted === true) compactionHandoffDue = true;
    return outcome;
  };
  const transferState = () => ({
    admittedDeliveryKeys: queue.admittedDeliveryKeys,
    history: cursor.history,
    serializedContext: cursor.serializedContext,
    sessionState: cursor.sessionState,
  });
  const compactionHandoffReady = (): boolean =>
    compactionHandoffDue &&
    progress.caller === undefined &&
    workingTasks(sessionTaskTable(cursor)).length === 0;
  const tryCompactionHandoff = async (): Promise<SessionLoopOutcome | undefined> => {
    if (!compactionHandoffReady() || queue.pendingCount > 0 || inbox.hasPending()) return undefined;
    const transfer = await handoff.tryCompactionTransfer(transferState());
    return transfer.kind === "transferred" ? transfer : undefined;
  };
  const runDeliveredTurn = async (
    next: Extract<NextTurnInstruction, { kind: "turn" }>,
  ): Promise<SessionActionResult> => {
    const transfer = await handoff.tryTransfer(next, transferState());
    if (transfer.kind === "transferred") return transfer;
    if (next.delivery.caller !== undefined) progress.caller = next.delivery.caller;
    return { action: await runTurn({ delivery: next.delivery }), kind: "action" };
  };
  const settleCancelledTurn = async (reportUsage: boolean, control?: ControlDelivery) => {
    const settled = await cursor.advanceWithHistory((state) =>
      settleCancelledTurnStep({ ...state, control, reportUsage }),
    );
    progress.caller = undefined;
    return settled;
  };
  const awaitPrewarmedAction = async (): Promise<SessionActionResult> => {
    while (true) {
      const next = await nextParkedActivity();
      awaitingFirstInput = false;
      switch (next.kind) {
        case "reset":
          return {
            kind: "terminal",
            outcome: expired(next.origin && controlDeliveryOf(next.origin)),
          };
        case "end":
          return { kind: "terminal", outcome: hookEnded(next.hook) };
        case "closed":
          if (inbox.takenOver) return await handoff.adoptTakeover();
          return { kind: "terminal", outcome: expired() };
        case "transferred":
          return next;
        case "expired":
          return { kind: "terminal", outcome: expired() };
        case "clear":
        case "compact":
          if (next.origin !== undefined)
            await ignore({
              control: controlDeliveryOf(next.origin),
              outcome: "ignored",
              source: next.kind,
            });
          continue;
        case "turn":
          return await runDeliveredTurn(next);
        case "cancel-turn":
          continue;
      }
    }
  };
  const runInitialAction = async (): Promise<SessionActionResult> => {
    if (boot.compactFirst === true) {
      await runTurn({ control: "compact" });
      compactionHandoffDue = false;
      const end = pendingSessionEnd(cursor.serializedContext);
      if (end !== undefined) return { kind: "terminal", outcome: hookEnded(end.hook) };
    }
    switch (boot.start.kind) {
      case "first-message":
        awaitingFirstInput = true;
        prewarmSettled = false;
        prewarming = cursor
          .advanceBeside(
            async ({ serializedContext, sessionState }) => {
              const prewarmed = await prewarmSessionStep({ serializedContext, sessionState });
              prewarmedSandbox = prewarmed.sandboxRunning;
              return prewarmed;
            },
            () => awaitingFirstInput,
          )
          .then(
            () => undefined,
            () => undefined,
          )
          .finally(() => {
            prewarmSettled = true;
          });
        return await awaitPrewarmedAction();
      case "parked":
        return { action: { kind: "park" }, kind: "action" };
      case "turn": {
        const { input } = boot.start;
        const action = await runTurn(input === undefined ? undefined : { delivery: input });
        return { action, kind: "action" };
      }
    }
  };

  try {
    const [actionResult, timerResult] = await Promise.allSettled([
      runInitialAction(),
      sessionTimeout?.start(),
    ]);
    if (timerResult.status === "rejected") throw timerResult.reason;
    if (actionResult.status === "rejected") throw actionResult.reason;
    const initial = actionResult.value;
    if (initial.kind !== "action") return initial;
    let action = initial.action;

    while (true) {
      if (action.kind === "done") {
        return { kind: "terminal", outcome: { action, kind: "done" } };
      }
      await settleUnstarted();

      if (action.cancelled === true) {
        const { caller } = progress;
        const settled = await settleCancelledTurn(caller !== undefined, action.cancelledBy);
        const end = pendingSessionEnd(cursor.serializedContext);
        if (end !== undefined) {
          progress.caller = caller;
          return {
            kind: "terminal",
            outcome: hookEnded(end.hook, { cancelled: { usage: settled.usage } }),
          };
        }
        if (caller !== undefined) {
          const notification = { caller, sessionId: boot.sessionId };
          await notifyCancelledTaskCallerStep(
            settled.usage === undefined ? notification : { ...notification, usage: settled.usage },
          );
        }
      } else {
        const end = pendingSessionEnd(cursor.serializedContext);
        if (end !== undefined) {
          return {
            kind: "terminal",
            outcome: hookEnded(end.hook, { settled: action.settled }),
          };
        }
        if (action.settled !== undefined) {
          if (progress.caller !== undefined) {
            await notifyTurnCallerStep({
              caller: progress.caller,
              lifecycle: "parked",
              sessionId: boot.sessionId,
              settled: action.settled,
            });
          }
          progress.caller = undefined;
        }
      }

      const transferred = await tryCompactionHandoff();
      if (transferred !== undefined) return transferred;

      turnControl ??= createTurnControl();
      const next = await nextParkedActivity();

      switch (next.kind) {
        case "reset":
          return { kind: "terminal", outcome: resetOutcome(next.origin) };
        case "end":
          return { kind: "terminal", outcome: hookEnded(next.hook) };
        case "closed":
          if (inbox.takenOver) return await handoff.adoptTakeover();
          return { kind: "terminal", outcome: { kind: "expired" } };
        case "transferred":
          return next;
        case "expired":
          return { kind: "terminal", outcome: { kind: "expired" } };
        case "clear":
        case "compact":
          if (next.kind === "clear")
            await cancelWorkingTasks(cursor, "turn-cancelled", { turnCalls: true });
          action = await runTurn(
            next.origin === undefined
              ? { control: next.kind }
              : { control: next.kind, controlDelivery: controlDeliveryOf(next.origin) },
          );
          continue;
        case "cancel-turn":
          await execution.cancelTurnWork();
          await settleCancelledTurn(
            false,
            next.origin === undefined ? undefined : controlDeliveryOf(next.origin),
          );
          sessionTimeout?.recordActivity();
          action = { ...action, settled: undefined };
          continue;
        case "turn": {
          const result = await runDeliveredTurn(next);
          if (result.kind !== "action") return result;
          action = result.action;
          continue;
        }
      }
    }
  } finally {
    awaitingFirstInput = false;
    await prewarming;
    await sessionTimeout?.dispose();
  }
}

function resetOutcome(origin: ControlOrigin | undefined): SessionTerminalOutcome {
  return origin === undefined
    ? { kind: "expired" }
    : { control: controlDeliveryOf(origin), kind: "expired" };
}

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
  dispatchRuns(
    input: CoordinationDispatchInput,
  ): Promise<WithSessionStateDelta<CoordinationDispatchResult>>;
  applyRunMessages(input: ApplyRunMessagesInput): Promise<ApplyRunMessagesResult>;
  until(at: number): Promise<void>;
}

export interface SessionExecutionInput {
  readonly capabilities?: SessionCapabilities;
  readonly cursor: SessionStateCursor;
  readonly host: SessionTurnHost;
  readonly inbox: SessionInboxReader;
  readonly queue: SessionInputQueue;
  readonly sessionId: string;
}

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
    options: { readonly caller?: TurnCaller; readonly control?: TurnControl } = {},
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
      const outcome = await this.runTurnSteps(turn, delivery);
      await this.applyBoundary(turn.takeBoundaryMessages(), outcome.kind === "done");
      if (outcome.kind === "park" && outcome.settled !== undefined)
        await cancelWorkingTasks(cursor, "turn-ended");
      return {
        ...outcome,
        ...(turn.caller !== undefined && { caller: turn.caller }),
        ...(turn.compacted && { compacted: true }),
      };
    } finally {
      turn.dispose();
    }
  }

  private async applyBoundary(
    messages: readonly WorkflowToolRunMessage[],
    ending = false,
    turn?: ActiveTurn,
  ): Promise<void> {
    const { cursor, host } = this.input;
    let applied: AppliedRunMessage[] = [];
    const flush = async (): Promise<void> => {
      if (applied.length === 0) return;
      const batch = applied;
      applied = [];
      const { cancelled } = await cursor.advance((state) =>
        host.applyRunMessages({ ...state, canCancelTurn: turn !== undefined, messages: batch }),
      );
      if (cancelled || pendingSessionEnd(cursor.serializedContext) !== undefined) turn?.abort();
    };
    for (const message of messages) {
      if (isAppliedRunMessage(message)) {
        if (!ending || !isAgentSessionMessage(message)) applied.push(message);
        continue;
      }
      await flush();
      await handleWorkflowToolRunMessage({ cursor, message });
    }
    await flush();
  }

  private async runTurnSteps(
    turn: ActiveTurn,
    delivery: TurnStepPayload | undefined,
  ): Promise<TurnOutcome> {
    const { cursor, host, inbox, queue } = this.input;
    let nextStepInput: TurnStepPayload | undefined = delivery;
    let bindCaller = turn.caller;
    while (true) {
      const caller = bindCaller;
      bindCaller = undefined;
      const observation = inbox.handoverObservation;
      const handover =
        observation?.attemptKey === this.observedHandoverAttemptKey ? undefined : observation;
      const step = (recover?: TurnStepInput["recover"]): Promise<TurnStepResult> =>
        cursor.advanceWithHistory((state) =>
          host.runTurnStep({
            ...state,
            handover,
            abortSignal: turn.signal,
            caller,
            input: nextStepInput,
            recover,
            steeringSignal: turn.steeringSignal,
          }),
        );
      const result = await step().catch((error: unknown) => {
        const thrown = exhaustedStepError(error);
        const name = isObject(thrown) ? readNonEmptyString(thrown.name) : undefined;
        return step({
          error: name === undefined ? {} : { name },
          ...(turn.signal.aborted && { stopped: true as const }),
        });
      });
      if (handover !== undefined) this.observedHandoverAttemptKey = handover.attemptKey;
      if (result.compacted === true) turn.compacted = true;

      const stepAdmission = queue.nextAdmission;
      const settles = result.action === "parked" && result.settled !== undefined;
      const ending = result.action === "done";
      await turn.admitBoundary(settles);
      await this.applyBoundary(turn.takeBoundaryMessages(), ending, ending ? undefined : turn);

      const waitsOnCalls = result.action === "paused" && result.on === "calls";
      if (
        result.action === "cancelled" ||
        (!settles &&
          result.action !== "done" &&
          pendingSessionEnd(cursor.serializedContext) !== undefined &&
          !isBetweenTurns(storedProjection(cursor.sessionState.snapshot.session.state))) ||
        (!settles && !waitsOnCalls && turn.signal.aborted)
      ) {
        return await this.finishCancelledTurn(turn);
      }

      switch (result.action) {
        case "done":
          return {
            isError: result.isError,
            kind: "done",
            output: result.output ?? "",
            usage: result.usage,
            usageDelta: result.usageDelta,
          };
        case "parked":
          return { kind: "park", settled: result.settled };
        case "paused": {
          const resumed = await this.resume(turn, result, stepAdmission);
          if (resumed === "cancelled") return await this.finishCancelledTurn(turn);
          nextStepInput = resumed;
          continue;
        }
        case "continue": {
          const steering = await turn.takeSteering();
          nextStepInput = steering === undefined ? undefined : { delivery: steering };
          continue;
        }
      }
    }
  }

  private async resume(
    turn: ActiveTurn,
    paused: TurnPause,
    heldSince: number,
  ): Promise<TurnStepPayload | undefined | "cancelled"> {
    const { cursor, capabilities, queue } = this.input;
    const context = cursor.serializedContext;
    const earlierCaller = earlierRemoteCaller(context);
    if (paused.on === "interaction" && earlierCaller !== undefined)
      throw new Error(formatEarlierRemoteCallerInputError(earlierCaller));
    if (
      paused.on === "interaction" &&
      paused.requestIds.length > 0 &&
      capabilities?.requestInput !== true &&
      !hasDelegatedCallerContext(context)
    )
      throw new Error(NO_INPUT_CAPABILITY_ERROR_MESSAGE);

    const pending =
      paused.on === "interaction"
        ? { attemptIds: new Set(paused.attemptIds), requestIds: new Set(paused.requestIds) }
        : undefined;
    let calls: CallWait | undefined;
    if (paused.on === "calls") {
      calls = new CallWait(
        this.input,
        paused.callIds,
        paused.dispatch ? await this.dispatchRuns() : [],
      );
      await calls.answerTaskToolCalls(paused.taskToolCalls);
    }
    let interrupted = false;
    while (true) {
      if (turn.signal.aborted || pendingSessionEnd(context) !== undefined) {
        turn.abort();
        return "cancelled";
      }
      if (pending !== undefined) {
        const callbacks = queue.takeAuthorizations(pending.attemptIds);
        if (callbacks !== undefined) return { delivery: { kind: "deliver", payloads: callbacks } };
        const answer = await turn.takeAnswers(pending.requestIds);
        if (answer !== undefined) return { delivery: answer };
        const steering = await turn.takeSteering({ heldSince });
        if (steering !== undefined) return { delivery: steering };
      }
      if (
        paused.on === "tasks" &&
        taskWaitResult(sessionTaskTable(cursor), { interrupted, timedOut: false }) !== undefined
      ) {
        const steering = await turn.takeSteering();
        return steering === undefined ? undefined : { delivery: steering };
      }
      const runtimeResults = await calls?.ready(interrupted);
      if (runtimeResults !== undefined) {
        const steering = await turn.takeSteering();
        return steering === undefined ? { runtimeResults } : { delivery: steering, runtimeResults };
      }
      const next = await turn.nextRuntimeEvent(calls?.timers() ?? []);
      if (next === "cancelled") return next;
      switch (next.kind) {
        case "steering":
          if (!interrupted) await calls?.interrupt();
          interrupted = true;
          continue;
        case "timeout":
          calls?.timedOut(next.callId);
          continue;
        case "runtime-action-result":
          calls?.acceptInbox(next.results);
          continue;
        case "workflow": {
          const result = await this.handleWorkflowMessage(next.message, turn);
          if (result !== undefined) calls?.acceptRun(result, next.message);
          continue;
        }
        case "input":
          continue;
      }
    }
  }

  private async dispatchRuns(): Promise<readonly RuntimeActionResult[]> {
    const { cursor, host, sessionId } = this.input;
    const dispatched = await cursor.advance(({ serializedContext, sessionState }) =>
      host.dispatchRuns({
        serializedContext,
        sessionState,
        workflowToolRunOwner: { inbox: sessionInboxHookToken(sessionCommandHookToken(sessionId)) },
      }),
    );
    const { executing, refused, started } = dispatched.pending;
    if (executing.length > 0 || started.length > 0 || refused.length > 0)
      await cursor.advance((state) =>
        publishDispatchedCallsStep({ ...state, pending: dispatched.pending }),
      );
    return dispatched.results;
  }

  async handleWorkflowMessage(
    message: WorkflowToolRunMessage,
    turn?: ActiveTurn,
  ): Promise<RuntimeActionResult | undefined> {
    if (!isAppliedRunMessage(message))
      return await handleWorkflowToolRunMessage({ cursor: this.input.cursor, message });
    const following =
      turn?.takeAppliedRunMessages() ?? takeLeadingAppliedRunMessages(this.input.inbox);
    await this.applyBoundary([message, ...following], false, turn);
    return undefined;
  }

  async cancelTurnWork(): Promise<void> {
    await cancelWorkingTasks(this.input.cursor, "turn-cancelled", { turnCalls: true });
  }

  private async finishCancelledTurn(turn: ActiveTurn): Promise<TurnOutcome> {
    await this.applyBoundary(turn.takeBoundaryMessages(isAgentSessionMessage));
    await this.cancelTurnWork();
    const by = turn.cancelledBy;
    return by === undefined
      ? { cancelled: true, kind: "park" }
      : { cancelled: true, cancelledBy: controlDeliveryOf(by), kind: "park" };
  }
}

interface TaskWait {
  readonly callId: string;
  readonly startedAtMs: number;
  readonly timer?: Promise<string>;
  timedOut: boolean;
}

class CallWait {
  private readonly cursor: SessionStateCursor;
  private readonly until: SessionTurnHost["until"];
  private readonly callIds: readonly string[];
  private readonly results: RuntimeActionResult[] = [];
  private readonly acceptedAtMs = new Map<string, number>();
  private readonly delegatedUsage = new Map<string, TokenUsage>();
  private taskWaits: TaskWait[] = [];

  constructor(
    session: Pick<SessionExecutionInput, "cursor" | "host">,
    callIds: readonly string[],
    dispatched: readonly RuntimeActionResult[],
  ) {
    this.cursor = session.cursor;
    this.until = session.host.until;
    this.callIds = callIds;
    const acceptedAtMs = Date.now();
    for (const result of dispatched) this.accept(result, acceptedAtMs);
  }

  async ready(interrupted: boolean): Promise<RuntimeActionResultStepInput | undefined> {
    this.taskWaits = await this.resolveTaskWaits(interrupted);
    const ready = resolveRuntimeActionResultsForCallIds({
      pendingCallIds: this.callIds,
      results: this.results,
    });
    if (ready === undefined) return undefined;
    const delegated = ready.flatMap(({ callId }) => {
      const usage = this.delegatedUsage.get(callId);
      return usage === undefined ? [] : [[callId, usage] as const];
    });
    return {
      acceptedAtMsByCallId: Object.fromEntries(
        ready.map(({ callId }) => [callId, this.acceptedAtMs.get(callId)!]),
      ),
      ...(delegated.length > 0 && { delegatedUsage: Object.fromEntries(delegated) }),
      results: ready,
    };
  }

  timers(): readonly Promise<string>[] {
    return this.taskWaits.flatMap(({ timer }) => (timer === undefined ? [] : [timer]));
  }

  timedOut(callId: string): void {
    for (const wait of this.taskWaits) if (wait.callId === callId) wait.timedOut = true;
  }

  acceptInbox(results: readonly RuntimeActionResult[]): void {
    const snapshot = this.cursor.sessionState.snapshot.session.state;
    const acceptedAtMs = Date.now();
    for (const result of results)
      if (
        result.kind === "tool-result" &&
        isInboxToolResultFromRecordedWorkflowToolRun(snapshot, result)
      )
        this.accept(result, acceptedAtMs);
  }

  acceptRun(result: RuntimeActionResult, message: WorkflowToolRunMessage): void {
    this.accept(result);
    if (message.kind === "outcome" && message.usage !== undefined)
      this.delegatedUsage.set(result.callId, message.usage);
  }

  async interrupt(): Promise<void> {
    const state = this.cursor.sessionState.snapshot.session.state;
    await Promise.all(
      this.callIds.flatMap((callId) => {
        if (this.acceptedAtMs.has(callId)) return [];
        const run = findBlockingWorkflowToolRun(state, callId);
        return run === undefined ? [] : [interruptWorkflowToolRun(run.address)];
      }),
    );
  }

  async answerTaskToolCalls(calls: readonly TaskToolCall[]): Promise<void> {
    const startedAtMs = calls.length === 0 ? 0 : await startTaskToolCallsStep();
    this.taskWaits = calls.flatMap((call) => {
      if (call.kind !== TASK_WAIT_TOOL_NAME) return [];
      const { callId, timeoutMs } = call;
      return [
        {
          callId,
          startedAtMs,
          timedOut: timeoutMs === 0,
          ...(timeoutMs !== undefined && {
            timer: this.until(startedAtMs + timeoutMs).then(() => callId),
          }),
        },
      ];
    });
    for (const call of calls)
      if (call.kind !== TASK_WAIT_TOOL_NAME) this.accept(await answerTaskCancel(this.cursor, call));
    this.taskWaits = await this.resolveTaskWaits(false);
  }

  private accept(result: RuntimeActionResult, acceptedAtMs = Date.now()): void {
    this.results.push(result);
    this.acceptedAtMs.set(result.callId, acceptedAtMs);
  }

  private async resolveTaskWaits(interrupted: boolean): Promise<TaskWait[]> {
    const table = sessionTaskTable(this.cursor);
    const waiting: TaskWait[] = [];
    for (const wait of this.taskWaits) {
      const result = taskWaitResult(table, { interrupted, timedOut: wait.timedOut });
      if (result === undefined) {
        waiting.push(wait);
        continue;
      }
      const text = renderTaskWaitResult(result, Date.now() - wait.startedAtMs);
      this.accept(taskToolResult(wait.callId, TASK_WAIT_TOOL_NAME, text));
    }
    return waiting;
  }
}

export type RuntimeEvent =
  | { readonly kind: "runtime-action-result"; readonly results: readonly RuntimeActionResult[] }
  | { readonly kind: "workflow"; readonly message: WorkflowToolRunMessage }
  | { readonly kind: "steering" }
  | { readonly kind: "timeout"; readonly callId: string }
  | { readonly kind: "input" }
  | "cancelled";

export class ActiveTurn {
  private readonly admitted = new Set<number>();
  private readonly routedToChildren = new Set<number>();
  private readonly mappedForHeldRequest = new Set<number>();
  private readonly reportedSteering = new Set<number>();
  private readonly runtimeResults: RuntimeEvent[] = [];
  private readonly controller: AbortController;
  #cancelledBy: ControlOrigin | undefined;
  readonly #control: boolean;
  private readonly expectedTurnId: string;
  private readonly input: SessionExecutionInput;
  private readonly identity: SteeringTurn;
  private readonly unsubscribe: () => void;
  private unsubscribeDelivery: () => void;
  private steeringController: AbortController;
  caller: TurnCaller | undefined;
  compacted = false;

  constructor(
    input: SessionExecutionInput,
    owner: {
      readonly caller: TurnCaller | undefined;
      readonly control?: boolean;
      readonly principal: string;
    },
    control: TurnControl = createTurnControl(),
  ) {
    this.controller = control.cancellation;
    this.steeringController = control.steering;
    this.input = input;
    this.caller = owner.caller;
    this.#control = owner.control === true;
    this.identity = { callerCallId: owner.caller?.callId, principal: owner.principal };
    this.expectedTurnId = activeTurnId(
      turnPosition(storedProjection(readDurableSession(input.cursor.sessionState).state)),
    );
    this.unsubscribe = input.inbox.onInterrupt((payload) => {
      if (this.cancelsThisTurn(payload)) this.abort();
    });
    this.unsubscribeDelivery = input.inbox.onDelivery(this.signalSteering);
  }

  private readonly signalSteering = (payload: SessionInboxPayload): void => {
    let delivery;
    try {
      delivery = decodeSessionInboxPayload(payload);
    } catch {
      return;
    }
    if (
      delivery.kind === "deliver" &&
      !this.input.queue.isDuplicate(delivery) &&
      isSteeringMessage(delivery, this.identity, { paused: this.awaitsPerson }) &&
      !this.input.cursor.sessionState.hasProxyInputRequests
    )
      this.steeringController.abort();
  };

  private get awaitsPerson(): boolean {
    const { state } = readDurableSession(this.input.cursor.sessionState);
    const view = storedProjection(state).view;
    return openRequests(view).length > 0 || openSignIns(view).length > 0;
  }

  get signal(): AbortSignal {
    return this.controller.signal;
  }

  dispose(): void {
    this.unsubscribe();
    this.unsubscribeDelivery();
  }

  get steeringSignal(): AbortSignal {
    return this.steeringController.signal;
  }

  private resetSteering(): void {
    if (!this.steeringController.signal.aborted) return;
    this.unsubscribeDelivery();
    this.steeringController = new AbortController();
    this.unsubscribeDelivery = this.input.inbox.onDelivery(this.signalSteering);
  }

  private steersNow(sequence: number): boolean {
    const delivery = this.input.queue.delivery(sequence);
    return (
      delivery !== undefined &&
      isSteeringMessage(delivery, this.identity, { paused: this.awaitsPerson })
    );
  }

  private forget(sequence: number): void {
    this.admitted.delete(sequence);
    this.reportedSteering.delete(sequence);
  }

  async admitBoundary(settled = false): Promise<void> {
    const pending = this.input.inbox.drain();
    for (const payload of pending) await this.admit(payload, settled);
  }

  async takeSteering(options?: SteeringOptions): Promise<DeliverHookPayload | undefined> {
    const steering: DeliverHookPayload[] = [];
    while (true) {
      const selection = this.input.queue.takeSteering(this.admitted, this.identity, {
        ...options,
        paused: this.awaitsPerson,
      });
      if (selection === undefined) break;
      for (const sequence of selection.sequences) this.forget(sequence);
      const routed = await routeSelectedDelivery(selection, this.input.cursor);
      if (routed.kind === "cancel-turn") {
        this.abort();
        break;
      }
      if (routed.kind === "turn") {
        steering.push(routed.delivery);
        break;
      }
    }
    this.resetSteering();
    if (
      !this.input.cursor.sessionState.hasProxyInputRequests &&
      [...this.admitted].some((sequence) => this.steersNow(sequence))
    )
      this.steeringController.abort();
    if (steering.length === 0) return undefined;
    const delivery = steering.length === 1 ? steering[0]! : coalesceDeliveries(steering);
    if (delivery.caller !== undefined) this.caller = delivery.caller;
    return delivery;
  }

  takeBoundaryMessages(
    only?: (message: WorkflowToolRunMessage) => boolean,
  ): WorkflowToolRunMessage[] {
    const taken: WorkflowToolRunMessage[] = [];
    const kept: RuntimeEvent[] = [];
    for (const event of this.runtimeResults) {
      const message = asBoundaryMessage(event);
      if (message === undefined || (only !== undefined && !only(message))) kept.push(event);
      else taken.push(message);
    }
    this.runtimeResults.splice(0, this.runtimeResults.length, ...kept);
    return taken;
  }

  takeAppliedRunMessages(): AppliedRunMessage[] {
    const admits = runMessageBatchBudget();
    const taken: AppliedRunMessage[] = [];
    for (let next = this.runtimeResults[0]; next !== undefined; next = this.runtimeResults[0]) {
      if (
        next === "cancelled" ||
        next.kind !== "workflow" ||
        !isAppliedRunMessage(next.message) ||
        !admits(next.message)
      )
        return taken;
      taken.push(next.message);
      this.runtimeResults.shift();
    }
    return [...taken, ...takeLeadingAppliedRunMessages(this.input.inbox, admits)];
  }

  async nextRuntimeEvent(timers: readonly Promise<string>[]): Promise<RuntimeEvent> {
    while (true) {
      const steered = await this.routeAdmittedToChildren();
      if (
        this.signal.aborted ||
        pendingSessionEnd(this.input.cursor.serializedContext) !== undefined
      ) {
        this.abort();
        return "cancelled";
      }
      if (steered) return { kind: "steering" };
      const event = this.runtimeResults.shift();
      if (event !== undefined) return event;
      const elapsed = await this.waitForInboxOrTimer(timers);
      if (elapsed !== undefined) return { callId: elapsed, kind: "timeout" };
      const payload = await this.input.inbox.next();
      if (payload === undefined)
        throw new Error("Session inbox closed before runtime actions completed.");
      if (await this.admit(payload)) return { kind: "input" };
      if (pendingSessionEnd(this.input.cursor.serializedContext) !== undefined) {
        this.abort();
        return "cancelled";
      }
    }
  }

  async takeAnswers(requestIds: ReadonlySet<string>): Promise<DeliverHookPayload | undefined> {
    for (const sequence of this.admitted) {
      let delivery = this.input.queue.delivery(sequence);
      if (delivery === undefined) continue;
      const responses = delivery.payloads.flatMap((payload) => payload.answers ?? []);
      if (responses.length === 0) continue;
      if (!responses.some((response) => requestIds.has(response.interactionId))) {
        if (this.mappedForHeldRequest.has(sequence)) continue;
        this.mappedForHeldRequest.add(sequence);
        const target = delivery;
        const mapped = await this.input.cursor.advance((state) =>
          mapHeldAnswersStep({ delivery: target, requestIds: [...requestIds], ...state }),
        );
        if (mapped.delivery === undefined) continue;
        delivery = mapped.delivery;
      }
      this.forget(sequence);
      const split = isSteeringDelivery(delivery, this.identity, { heldOnPerson: true })
        ? undefined
        : splitAnswers(delivery);
      this.input.queue.replaceDelivery(sequence, split?.rest);
      return split?.answers ?? delivery;
    }
    return undefined;
  }

  private async waitForInboxOrTimer(
    timers: readonly Promise<string>[],
  ): Promise<string | undefined> {
    if (timers.length === 0 || this.input.inbox.hasPending()) return undefined;
    const inboxReady = this.input.inbox.whenPending().then(() => undefined);
    return await Promise.race([inboxReady, ...timers]);
  }

  private cancelsThisTurn(payload: SessionInboxPayload): boolean {
    if (payload.kind === "reset" || payload.kind === "session-failure") return true;
    if (this.#control) return false;
    if (payload.kind === "clear") return true;
    if (payload.kind !== "cancel") return false;
    return payload.turnId === undefined || payload.turnId === this.expectedTurnId;
  }

  private async admit(value: SessionInboxPayload, settled = false): Promise<boolean> {
    const admitted = await admitSessionInboxPayload(value, this.input);
    switch (admitted.kind) {
      case "delivery":
        this.admitted.add(admitted.admission.sequence);
        return true;
      case "runtime-action-result":
        this.runtimeResults.push({
          kind: "runtime-action-result",
          results: admitted.payload.results,
        });
        return false;
      case "workflow":
        this.runtimeResults.push({ kind: "workflow", message: admitted.message });
        return false;
      case "cancel":
        if (
          (!settled || value.kind !== "cancel") &&
          this.cancelsThisTurn(value) &&
          this.#cancelledBy === undefined
        ) {
          this.#cancelledBy ??= admitted.origin;
          this.abort();
        } else if (admitted.origin !== undefined) {
          const control = controlDeliveryOf(admitted.origin);
          await this.input.cursor.advance((state) =>
            settleControlDeliveryStep({
              ...state,
              settlement: { control, outcome: "ignored", source: "cancel" },
            }),
          );
        }
        return false;
      case "unsupported": {
        const { settlement } = admitted;
        await this.input.cursor.advance((state) =>
          settleControlDeliveryStep({ ...state, settlement }),
        );
        return false;
      }
      case "consumed":
        return value.kind === "authorization-callback";
    }
  }

  private async routeAdmittedToChildren(): Promise<boolean> {
    let steered = false;
    for (const sequence of this.admitted) {
      const delivery = this.input.queue.delivery(sequence);
      if (delivery === undefined) {
        this.forget(sequence);
        continue;
      }
      if (!this.routedToChildren.has(sequence)) {
        this.routedToChildren.add(sequence);
        const routed = await this.input.cursor.advance((state) =>
          routeDeliverToChildren({ delivery, ...state }),
        );
        if (routed.kind === "cancel-turn") {
          this.input.queue.replaceDelivery(sequence, undefined);
          this.forget(sequence);
          this.abort();
          return false;
        }
        this.input.queue.replaceDelivery(sequence, routed.remainder);
        if (routed.remainder === undefined) {
          this.forget(sequence);
          continue;
        }
      }
      if (this.reportedSteering.has(sequence) || !this.steersNow(sequence)) continue;
      this.reportedSteering.add(sequence);
      steered = true;
    }
    return steered;
  }

  get cancelledBy(): ControlOrigin | undefined {
    return this.#cancelledBy;
  }

  abort(): void {
    if (this.controller.signal.aborted) return;
    this.controller.abort(new TurnCancelledError());
  }
}

function asBoundaryMessage(event: RuntimeEvent): WorkflowToolRunMessage | undefined {
  if (event === "cancelled" || event.kind !== "workflow") return undefined;
  if (event.message.from.taskId !== undefined) return event.message;
  if (isAgentSessionMessage(event.message)) return event.message;
  return undefined;
}

function splitAnswers(delivery: DeliverHookPayload): {
  readonly answers: DeliverHookPayload;
  readonly rest: DeliverHookPayload | undefined;
} {
  const answers = delivery.payloads.flatMap((payload, index) =>
    payload.answers === undefined ? [] : [{ index, payload: { answers: payload.answers } }],
  );
  const rest = delivery.payloads.flatMap((payload, index) => {
    if (payload.message === undefined) return [];
    const { answers: _answers, ...other } = payload;
    return [{ index, payload: other }];
  });
  const selectedAnswers = selectDeliveryPayloads(delivery, answers);
  const messageIndices = new Set(rest.map(({ index }) => index));
  return {
    answers: {
      ...selectedAnswers,
      deliveryMetadata: selectedAnswers.deliveryMetadata?.map((entry) => ({
        ...entry,
        deliveryId: messageIndices.has(answers[entry.payloadIndex]!.index)
          ? answersDeliveryId(entry.deliveryId)
          : entry.deliveryId,
      })),
    },
    rest: rest.length === 0 ? undefined : selectDeliveryPayloads(delivery, rest),
  };
}
