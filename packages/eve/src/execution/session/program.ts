import type { CodeUpgradePort } from "#context/core-host.js";
import { isSessionStateEligibleForUpgrade } from "#execution/core/code-upgrade-eligibility.js";
import { pendingSessionEnd } from "#definitions/continuation.js";
import { settleControlDeliveryStep } from "#hosts/workflow/session/settle-control-delivery-step.js";
import type { ControlSettlement } from "#harness/facts.js";
import { emitDataStep } from "#hosts/workflow/session/emit-data-step.js";
import type { DataEmittedData } from "#protocol/session-events/families/data.js";
import { controlDeliveryOf } from "#execution/session/control-delivery.js";
import type { ControlDelivery } from "#harness/types.js";
import { STUB_CONTEXT_KEY, type StubScope } from "#tool-stubs/types.js";
import { runServingToolStubs, type ToolStubHost } from "#execution/tool-stub-host.js";
import type { DeliverHookPayload, SessionCapabilities, TurnCaller } from "#channel/types.js";
import type { AgentWorkflowRetentionDefinition } from "#shared/agent-definition.js";
import { SESSION_CALLBACK_CONTEXT_KEY_NAME } from "#context/key-names.js";
import { resolveLocalInitialTurnCaller } from "#subagents/initial-caller.js";
import {
  notifyCancelledTaskCallerStep,
  notifyTurnCallerStep,
  resolveInitialTurnCallerStep,
} from "#hosts/workflow/subagents/parent-notification.js";
import { readDurableSession } from "#execution/durable-session-read.js";
import {
  replaceDurableSessionSnapshot,
  type DurableSessionState,
} from "#execution/durable-session-store.js";
import { isBetweenTurns, storedProjection } from "#harness/session-machine/view.js";
import { turnCoordinates } from "#protocol/session-projection.js";
import type { HarnessModelMessage } from "#harness/messages.js";
import { nextTurnDelivery, type NextTurnInstruction } from "#execution/session/next-input.js";
import { SessionInputQueue, type ControlOrigin } from "#execution/session/input-queue.js";
import { SessionExecution, type SessionTurnHost } from "#execution/session/turn.js";
import {
  createTurnControl,
  nextTurnControl,
  type TurnControl,
} from "#execution/session/turn-control.js";
import { SessionStateCursor } from "#execution/session/state-cursor.js";
import {
  takeLeadingContinuationWakeMessages,
  withdrawOutcomeRunQuestions,
} from "#execution/session/workflow-tool-run.js";
import {
  hasWorkingDetachedTasks,
  idleResumableWorkflowTaskIds,
  isContinuationWakeMessage,
  toContinuationWake,
} from "#execution/tools/workflow/continuation-state.js";
import { runMessageBatchBudget } from "#execution/tools/workflow/messages.js";
import type { TurnOutcome, TurnStepPayload } from "#execution/session/turn-step-types.js";
import { settleCancelledTurnStep } from "#hosts/workflow/runtime/settle-cancelled-turn-step.js";
import { finalizeSession, type SessionTerminalOutcome } from "#execution/session/finalization.js";
import { type SessionInboxHandle } from "#execution/session-inbox/inbox.js";
import type { SessionTimeoutControl, SessionTimeoutSnapshot } from "#execution/session/timeout.js";
import { prewarmSessionStep } from "#hosts/workflow/session/prewarm-step.js";
import { stopIdleSessionSandboxStep } from "#hosts/workflow/session/idle-sandbox-step.js";
import type { SandboxRunning } from "#sandbox/state.js";
import {
  readCodeUpgradeState,
  recordCodeUpgradeCompleted,
  recordCodeUpgradeRetained,
  writeCodeUpgradeState,
} from "#kernel/upgrade.js";
import type { WorkflowEntryResult } from "#execution/session/entry-input.js";

function createSafeOuterWorkflowError(): Error {
  const error = new Error("Agent workflow failed. Inspect the private session trace for details.");
  error.name = "EveWorkflowFailure";
  return error;
}

export type SessionStart =
  | { readonly kind: "turn"; readonly input: DeliverHookPayload | undefined }
  | { readonly kind: "first-message" }
  | { readonly kind: "parked" };

export interface SessionUpgradeSnapshot {
  readonly admittedDeliveryKeys: readonly string[];
  readonly claimedTokens: readonly string[];
  readonly history: HarnessModelMessage[];
  readonly serializedContext: Record<string, unknown>;
  readonly sessionState: DurableSessionState;
  readonly timeout?: SessionTimeoutSnapshot;
}

export interface SessionBoot {
  readonly admittedDeliveryKeys: readonly string[];
  readonly caller: TurnCaller | undefined;
  readonly capabilities?: SessionCapabilities;
  readonly history: HarnessModelMessage[];
  readonly initialTurnControl?: TurnControl;
  readonly onComplete?: (result: WorkflowEntryResult) => Promise<void>;
  readonly retireIdleTasks?: boolean;
  readonly start: SessionStart;
  readonly retention?: AgentWorkflowRetentionDefinition;
  readonly serializedContext: Record<string, unknown>;
  readonly sessionId: string;
  readonly sessionState: DurableSessionState;
  readonly sessionTimeoutControl?: SessionTimeoutControl;
  readonly sessionWritable: WritableStream<Uint8Array>;
}

type SessionLoopOutcome = SessionTerminalOutcome | { readonly kind: "upgraded" };

type SessionActionResult =
  | { readonly action: TurnOutcome; readonly kind: "action" }
  | { readonly kind: "terminal"; readonly outcome: SessionLoopOutcome };

interface SessionProgress {
  caller: TurnCaller | undefined;
  turnId?: string;
}

export interface SessionHost extends SessionTurnHost {
  readonly codeUpgrade?: (snapshot: () => SessionUpgradeSnapshot) => CodeUpgradePort | undefined;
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
  let result: WorkflowEntryResult = { output: "", isError: true };
  let finalizing = false;
  let upgraded = false;
  try {
    result = await runServingToolStubs(host.toolStubs, scope, boot.sessionId, async () => {
      let outcome: SessionLoopOutcome;
      try {
        outcome = await runSessionLoop(boot, { cursor, host, inbox, progress });
      } finally {
        await inbox.dispose();
      }
      if (outcome.kind === "upgraded") {
        upgraded = true;
        result = { output: "" };
        return result;
      }
      finalizing = true;
      result = await finalizeSession(outcome, {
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
    if (!upgraded) await boot.onComplete?.(result);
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
    caller =
      input.serializedContext[SESSION_CALLBACK_CONTEXT_KEY_NAME] !== undefined
        ? await resolveInitialTurnCallerStep({ serializedContext: input.serializedContext })
        : resolveLocalInitialTurnCaller(input.serializedContext);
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
  const queue = new SessionInputQueue(boot.admittedDeliveryKeys);
  const sessionTimeout = boot.sessionTimeoutControl;
  const codeUpgrade = host.codeUpgrade?.(() => ({
    admittedDeliveryKeys: queue.admittedDeliveryKeys,
    claimedTokens: inbox.claimedTokens?.() ?? [],
    history: cursor.history,
    serializedContext: cursor.serializedContext,
    sessionState: cursor.sessionState,
    ...(sessionTimeout?.getState !== undefined && { timeout: sessionTimeout.getState() }),
  }));
  const turnHost: SessionTurnHost =
    codeUpgrade === undefined
      ? host
      : {
          ...host,
          runTurnStep: (stepInput) =>
            host.runTurnStep({
              ...stepInput,
              codeUpgrade: {
                currentRevision: codeUpgrade.currentRevision,
                transferCost: codeUpgrade.transferCost,
              },
            }),
        };
  const unstarted: ControlSettlement[] = [];
  const unstartedData: DataEmittedData[] = [];
  const started = () =>
    storedProjection(cursor.sessionState.snapshot.session.state).view.session.status !== "new";
  const emitData = async (data: DataEmittedData): Promise<void> => {
    if (!started()) {
      unstartedData.push(data);
      return;
    }
    await cursor.advance((state) => emitDataStep({ ...state, data }));
  };
  const execution = new SessionExecution({
    capabilities: boot.capabilities,
    cursor,
    emitData,
    host: turnHost,
    inbox,
    queue,
    sessionId: boot.sessionId,
  });
  let timerFailure: Promise<never> | undefined;
  let timerError: { readonly error: unknown } | undefined;
  let prewarming: Promise<void> = Promise.resolve();
  let prewarmSettled = true;
  let awaitingFirstInput = false;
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
    for (const data of unstartedData.splice(0))
      await cursor.advance((state) => emitDataStep({ ...state, data }));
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
  let upgraded = false;
  let resolveUpgraded: (() => void) | undefined;
  const upgradedSignal = new Promise<{ readonly kind: "upgraded" }>((resolve) => {
    resolveUpgraded = () => resolve({ kind: "upgraded" });
  });
  const sandboxMayBeRunning = (): SandboxRunning | undefined =>
    readDurableSession(cursor.sessionState).sandboxState?.running ?? prewarmedSandbox;
  const sessionBusy = (): boolean =>
    queue.pendingCount > 0 ||
    hasWorkingDetachedTasks(cursor.sessionState.snapshot.session.state) ||
    !isBetweenTurns(storedProjection(cursor.sessionState.snapshot.session.state));
  const beforeInbox = async (other: Promise<unknown>): Promise<boolean> =>
    await Promise.race([
      inbox.whenPending().then(() => false),
      upgradedSignal.then(() => false),
      other.then(() => true),
    ]);
  const stopSandboxOnceIdle = async (): Promise<void> => {
    while (!inbox.hasPending() && !upgraded) {
      if (!prewarmSettled) {
        if (!(await beforeInbox(prewarming))) return;
        continue;
      }
      const running = sandboxMayBeRunning();
      if (running === undefined) idleWindow = undefined;
      if (running === undefined || idleWindow === "attempted" || sessionBusy()) return;
      if (running.idleTimeoutMs > 0) {
        idleWindow ??= host.until(Date.now() + running.idleTimeoutMs);
        if (!(await beforeInbox(idleWindow)) || inbox.hasPending() || upgraded) return;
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
  const retireIdleServeTasks = async (includeAgents: boolean): Promise<void> => {
    if (host.cancelWork === undefined) return;
    const taskIds = idleResumableWorkflowTaskIds(cursor.sessionState.snapshot.session.state, {
      includeAgents,
    });
    if (taskIds.length === 0) return;
    await cursor
      .advance((state) =>
        host.cancelWork!({
          ...state,
          endResumable: true,
          reason: "code-upgrade",
          taskIds,
        }),
      )
      .catch(() => undefined);
  };
  let upgradeWindow: { readonly at: number; readonly promise: Promise<void> } | undefined;
  const upgradeOnceIdle = async (): Promise<void> => {
    if (codeUpgrade === undefined) return;
    while (!inbox.hasPending() && !upgraded) {
      if (!prewarmSettled) {
        if (!(await beforeInbox(prewarming))) return;
        continue;
      }
      const state = cursor.sessionState.snapshot.session.state;
      const upgradeState = readCodeUpgradeState(state);
      const target = upgradeState?.observedRevision;
      const upgradeAt = upgradeState?.upgradeAt;
      if (
        target === undefined ||
        (codeUpgrade.currentRevision !== "" && target === codeUpgrade.currentRevision) ||
        upgradeAt === undefined ||
        sessionBusy() ||
        !isSessionStateEligibleForUpgrade(state, Date.now())
      ) {
        upgradeWindow = undefined;
        return;
      }
      if (upgradeAt > Date.now()) {
        if (upgradeWindow?.at !== upgradeAt) {
          upgradeWindow = { at: upgradeAt, promise: host.until(upgradeAt) };
        }
        if (!(await beforeInbox(upgradeWindow.promise)) || inbox.hasPending() || upgraded) return;
        const currentState = cursor.sessionState.snapshot.session.state;
        if (sessionBusy() || !isSessionStateEligibleForUpgrade(currentState, Date.now())) return;
      }
      upgradeWindow = undefined;
      const outcome = await codeUpgrade.upgrade(target).catch(() => "retained" as const);
      if (outcome === "upgraded" && codeUpgrade.transferCost === "transfer") {
        upgraded = true;
        resolveUpgraded?.();
        return;
      }
      const nextUpgrade =
        outcome === "upgraded"
          ? recordCodeUpgradeCompleted(Date.now())
          : recordCodeUpgradeRetained(
              readCodeUpgradeState(cursor.sessionState.snapshot.session.state),
            );
      cursor.updateSessionState((current) =>
        replaceDurableSessionSnapshot({
          session: {
            ...current.snapshot.session,
            state: writeCodeUpgradeState(current.snapshot.session.state, nextUpgrade),
          },
          state: current,
        }),
      );
      if (outcome === "upgraded") await retireIdleServeTasks(false);
      return;
    }
  };
  const whileWaiting = async (): Promise<void> => {
    await Promise.all([stopSandboxOnceIdle(), upgradeOnceIdle()]);
  };

  const nextParkedActivity = async (): Promise<
    | Exclude<NextTurnInstruction, { kind: "workflow" | "cancel-working-tasks" }>
    | {
        readonly kind: "continuation-wakes";
        readonly wakes: NonNullable<TurnStepPayload["continuationWakes"]>;
      }
    | { readonly kind: "upgraded" }
  > => {
    while (true) {
      if (upgraded) return { kind: "upgraded" };
      if (timerError !== undefined) throw timerError.error;
      const delivery = nextTurnDelivery({
        cursor,
        emitData,
        hasWorkingTasks: () => hasWorkingDetachedTasks(cursor.sessionState.snapshot.session.state),
        ignore,
        inbox,
        queue,
        whileWaiting,
      });
      const next =
        timerFailure === undefined
          ? await Promise.race([upgradedSignal, delivery])
          : await Promise.race([upgradedSignal, timerFailure, delivery]);
      if (next.kind === "upgraded") return next;
      if (next.kind === "workflow") {
        if (isContinuationWakeMessage(next.message)) {
          const admits = runMessageBatchBudget();
          admits(next.message);
          const batch = [next.message, ...takeLeadingContinuationWakeMessages(inbox, admits)];
          await withdrawOutcomeRunQuestions(cursor, batch);
          return { kind: "continuation-wakes", wakes: batch.map(toContinuationWake) };
        }
        await execution.handleWorkflowMessage(next.message);
        continue;
      }
      if (next.kind === "cancel-working-tasks") {
        await execution.cancelWorkingTasks("turn-cancelled");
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

  let turnControl: TurnControl | undefined = boot.initialTurnControl ?? createTurnControl();
  const runTurn = async (payload: TurnStepPayload | undefined): Promise<TurnOutcome> => {
    const caller = progress.caller;
    const control = turnControl;
    turnControl = undefined;
    if (
      started() &&
      payload?.delivery !== undefined &&
      codeUpgrade !== undefined &&
      codeUpgrade.transferCost === "zero" &&
      !sessionBusy() &&
      isSessionStateEligibleForUpgrade(cursor.sessionState.snapshot.session.state, Date.now())
    ) {
      const pendingUpgradeAt = readCodeUpgradeState(
        cursor.sessionState.snapshot.session.state,
      )?.upgradeAt;
      if (pendingUpgradeAt === undefined || pendingUpgradeAt <= Date.now()) {
        const outcome = await codeUpgrade.upgrade("").catch(() => "retained" as const);
        if (outcome === "upgraded") {
          cursor.updateSessionState((current) =>
            replaceDurableSessionSnapshot({
              session: {
                ...current.snapshot.session,
                state: writeCodeUpgradeState(
                  current.snapshot.session.state,
                  recordCodeUpgradeCompleted(Date.now()),
                ),
              },
              state: current,
            }),
          );
          await retireIdleServeTasks(false);
        }
      }
    }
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
    return outcome;
  };
  const runDeliveredTurn = async (
    next: Extract<NextTurnInstruction, { kind: "turn" }>,
  ): Promise<TurnOutcome> => {
    if (next.delivery.caller !== undefined) progress.caller = next.delivery.caller;
    const payload = next.context === undefined ? {} : { context: next.context };
    return await runTurn({ ...payload, delivery: next.delivery });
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
        case "expired":
          return { kind: "terminal", outcome: expired() };
        case "upgraded":
          return { kind: "terminal", outcome: { kind: "upgraded" } };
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
          return { action: await runDeliveredTurn(next), kind: "action" };
        case "continuation-wakes":
          return { action: await runTurn({ continuationWakes: next.wakes }), kind: "action" };
        case "cancel-turn":
          continue;
      }
    }
  };
  const runInitialAction = async (): Promise<SessionActionResult> => {
    if (boot.retireIdleTasks === true) await retireIdleServeTasks(true);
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
        return await awaitPrewarmedAction();
      case "turn": {
        const { input } = boot.start;
        const action = await runTurn(input === undefined ? undefined : { delivery: input });
        return { action, kind: "action" };
      }
    }
  };

  let timerStarted = false;
  const armTimer = (): void => {
    if (timerStarted || sessionTimeout === undefined) return;
    timerStarted = true;
    const failure = sessionTimeout.start().then(
      () => {
        if (timerFailure === failure) timerFailure = undefined;
        return new Promise<never>(() => {});
      },
      (error: unknown) => {
        if (timerFailure === failure) timerError = { error };
        throw error;
      },
    );
    failure.catch(() => undefined);
    timerFailure = failure;
  };

  try {
    if (boot.start.kind !== "turn") armTimer();
    const initial = await runInitialAction();
    if (initial.kind !== "action") return initial.outcome;
    let action = initial.action;

    while (true) {
      if (action.kind === "done") {
        return { action, kind: "done" };
      }
      await settleUnstarted();

      if (action.cancelled === true) {
        const { caller } = progress;
        const settled = await settleCancelledTurn(caller !== undefined, action.cancelledBy);
        const end = pendingSessionEnd(cursor.serializedContext);
        if (end !== undefined) {
          progress.caller = caller;
          return hookEnded(end.hook, { cancelled: { usage: settled.usage } });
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
          return hookEnded(end.hook, { settled: action.settled });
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

      armTimer();

      turnControl ??= createTurnControl();
      const next = await nextParkedActivity();

      switch (next.kind) {
        case "reset":
          return resetOutcome(next.origin);
        case "end":
          return hookEnded(next.hook);
        case "closed":
        case "expired":
          return { kind: "expired" };
        case "upgraded":
          return { kind: "upgraded" };
        case "clear":
        case "compact":
          if (next.kind === "clear")
            await execution.cancelWorkingTasks("turn-cancelled", { turnCalls: true });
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
        case "continuation-wakes":
          action = await runTurn({ continuationWakes: next.wakes });
          continue;
        case "turn":
          action = await runDeliveredTurn(next);
          continue;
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
