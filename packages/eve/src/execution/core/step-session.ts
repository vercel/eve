import type { ModelMessage } from "ai";

import type { ApprovalMemory } from "#approval/evaluation.js";
import type { AlsContext } from "#context/container.js";
import { resolveKey, type ContextKey } from "#context/key.js";
import {
  ParentSessionKey,
  ScheduleIdKey,
  SessionCallbackKey,
  SessionPredecessorKey,
} from "#context/keys.js";
import {
  DefinitionFailedError,
  evaluateStepValues,
  isDynamicModelSelectionError,
  type StepSource,
} from "#definitions/harness/stack.js";
import { resolveCoreHost, resolvedCoreHost, type ResolvedCoreHost } from "#context/core-host.js";
import { inspectContinuations } from "#execution/core/continuation-driver.js";
import { withClientContext, type Prompt } from "#execution/step/prompt.js";
import { type HarnessModelMessage, validateHarnessModelMessages } from "#harness/messages.js";
import type { EveModelMessage } from "#shared/eve-message.js";
import {
  applyTransition,
  dropClosedRecords,
  type Publish,
  sessionView,
  type Transition,
  unchangedBy,
} from "#harness/session-machine/commit.js";
import { recordAppliedSession, type StepProjection } from "#harness/session-machine/current.js";
import { changeHistory } from "#harness/session-machine/history.js";
import {
  fail,
  receive,
  saveContinuations,
  suspendStep,
} from "#harness/session-machine/transitions.js";
import {
  activeTurnId,
  ownOpenRequestIds,
  runtimeWait,
  type SessionView,
  turnPosition,
  type TurnPosition,
} from "#harness/session-machine/view.js";
import { isTurnCancellation, throwIfTurnAborted } from "#harness/turn-cancellation.js";
import type {
  Commit,
  HarnessEmitFn,
  HarnessSession,
  HarnessStepInput,
  HitlPort,
  KernelConfig,
  SessionPublication,
  StepInstrumentation,
  StepResult,
} from "#harness/types.js";
import { hasWakingTurnInput } from "#shared/client-context.js";
import { createErrorId, createLogger } from "#context/logging.js";
import { sessionWait, type SessionWait, type WaitFacts } from "#kernel/wait.js";
import { activeTurnIdOf } from "#protocol/session-projection.js";
import { toErrorMessage } from "#shared/errors.js";

const log = createLogger("harness.step");

export const EMPTY_APPROVAL_MEMORY: ApprovalMemory = { pending: [], remembered: {} };

export function bareUnsupported(feature: string): never {
  throw new Error(`${feature} unavailable in bare mode.`);
}

export function assertBareBudgetAllowed(
  config: Pick<KernelConfig, "hitl" | "sessionUsageLimit">,
): void {
  if (config.hitl === undefined && config.sessionUsageLimit !== undefined) {
    bareUnsupported("Session usage limits require HITL and are");
  }
}

export function enforceStepBudget(
  runtime: StepRuntime,
  store: SessionStore,
  messages: readonly ModelMessage[],
): Promise<StepResult | undefined> {
  assertBareBudgetAllowed(runtime.config);
  return runtime.config.hitl?.budget(runtime, store, messages) ?? Promise.resolve(undefined);
}

export async function suspendAndPark(
  runtime: StepRuntime,
  store: SessionStore,
  step: {
    readonly endsTurn?: true;
    readonly event: Parameters<typeof suspendStep>[1]["event"];
    readonly excludedTools?: readonly string[];
    readonly extendHistory?: readonly ModelMessage[];
    readonly messages: readonly ModelMessage[];
    readonly program?: { readonly callId: string };
  },
  continuations: readonly Parameters<typeof saveContinuations>[1][number][],
  tasks: Parameters<typeof suspendStep>[1]["tasks"] = [],
  onPark?: (parked: Parameters<typeof suspendStep>[1]) => Promise<void>,
): Promise<StepResult> {
  if (step.extendHistory !== undefined) {
    store.setSession(changeHistory(store.session(), { extend: step.extendHistory }));
  }
  const { extendHistory: _, ...rest } = step;
  const parked = { ...rest, tasks };
  await (onPark ? onPark(parked) : store.apply(suspendStep(store.view(), parked)));
  if (continuations.length > 0) await store.apply(saveContinuations(store.view(), continuations));
  return parkSession(runtime, store);
}

export async function parkStepBatch(
  runtime: StepRuntime,
  store: SessionStore,
  step: Parameters<HitlPort["park"]>[2],
  batch: Parameters<HitlPort["park"]>[3],
): Promise<StepResult> {
  const hitl = runtime.config.hitl;
  if (hitl !== undefined) return hitl.park(runtime, store, step, batch);
  const ask = batch.asks?.[0];
  if (ask !== undefined) bareUnsupported(`Tool "${ask.call.toolName}" requires approval, which is`);
  if (batch.signIns?.length) bareUnsupported("Sign-in is");
  if (batch.workflowCalls?.length || batch.promoted?.length) {
    bareUnsupported("Background tasks are");
  }
  return suspendAndPark(runtime, store, step, batch.continuations ?? []);
}

export interface SessionStore {
  readonly session: () => HarnessSession;
  readonly view: () => SessionView;
  readonly position: () => TurnPosition;
  setSession(next: HarnessSession): void;
  apply(change: Transition | Commit, messages?: readonly ModelMessage[]): Promise<void>;
  publish(publication: SessionPublication, messages?: readonly ModelMessage[]): Promise<void>;
}

export interface StepRuntime {
  readonly config: KernelConfig;
  readonly consumeDeferCallerSteeredClear: () => boolean;
  readonly ctx: AlsContext;
  readonly emit: HarnessEmitFn | undefined;
  readonly endsTurn: boolean;
  readonly finalReplyOnly: boolean;
  readonly hasDelegatedCaller: boolean;
  readonly hostPorts: ResolvedCoreHost;
  readonly instrumentation: StepInstrumentation | undefined;
  readonly setFrameworkTools: (names: ReadonlySet<string>) => void;
  readonly isFrameworkTool: (name: string) => boolean;
}

export function stepSourceOf(
  runtime: Pick<StepRuntime, "config" | "ctx" | "endsTurn" | "finalReplyOnly">,
  store: Pick<SessionStore, "session" | "view">,
): StepSource & { readonly config: KernelConfig; readonly session: HarnessSession } {
  return {
    config: runtime.config,
    ctx: runtime.ctx,
    endsTurn: runtime.endsTurn,
    finalReplyOnly: runtime.finalReplyOnly,
    get session() {
      return store.session();
    },
    view: () => store.view(),
  };
}

export function createStepRuntimeAndStore(input: {
  readonly config: KernelConfig;
  readonly consumeDeferCallerSteeredClear?: () => boolean;
  readonly ctx: AlsContext;
  readonly emit: HarnessEmitFn | undefined;
  readonly instrumentation: StepInstrumentation | undefined;
  readonly isFrameworkTool: (name: string) => boolean;
  readonly live: StepProjection;
  readonly publish: Publish;
  readonly session: HarnessSession;
  readonly setFrameworkTools: (names: ReadonlySet<string>) => void;
}): { readonly runtime: StepRuntime; readonly store: SessionStore } {
  const { ctx, live } = input;
  let currentSession = input.session;
  const hasDelegatedCaller =
    ctx?.get(ParentSessionKey) !== undefined || ctx?.get(SessionCallbackKey) !== undefined;

  const store: SessionStore = {
    session: () => currentSession,
    view: () => sessionView(live.read(), currentSession.state),
    position: () => turnPosition(live.read()),
    setSession(next) {
      currentSession = next;
    },
    async apply(change, messages) {
      const transition = "events" in change ? change : unchangedBy(change, store.view().turn);
      currentSession = dropClosedRecords(
        await applyTransition(currentSession, transition, input.publish, messages),
        live.read(),
      );
      if (ctx !== undefined) recordAppliedSession(ctx, currentSession);
    },
    publish: input.publish,
  };

  const runtime: StepRuntime = {
    config: input.config,
    consumeDeferCallerSteeredClear: input.consumeDeferCallerSteeredClear ?? (() => false),
    ctx,
    emit: input.emit,
    endsTurn: !hasDelegatedCaller && input.session.outputSchema === undefined,
    finalReplyOnly: hasDelegatedCaller || ctx?.get(ScheduleIdKey) !== undefined,
    hasDelegatedCaller,
    hostPorts:
      input.config.hostPorts === undefined
        ? resolvedCoreHost()
        : resolveCoreHost(input.config.hostPorts),
    instrumentation: input.instrumentation,
    isFrameworkTool: input.isFrameworkTool,
    setFrameworkTools: input.setFrameworkTools,
  };

  return { runtime, store };
}

export function hasQueuedTurnInput(view: SessionView): boolean {
  return hasWakingTurnInput(view.turn.queued);
}

export function waitFactsOf(view: SessionView, state: HarnessSession["state"]): WaitFacts {
  return {
    activeTurnId: activeTurnIdOf(view.projection),
    hasQueuedTurnInput: hasQueuedTurnInput(view),
    hasOtherPersonWait: view.signIns.length > 0,
    ownOpenRequestIds: ownOpenRequestIds(view),
    taskCallIds: runtimeWait(state)?.callIds ?? [],
    tables: view.projection.view,
  };
}

export function waitOf(
  runtime: StepRuntime,
  store: SessionStore,
  facts?: Partial<WaitFacts>,
): SessionWait {
  const view = store.view();
  return sessionWait(
    { ...waitFactsOf(view, store.session().state), ...facts },
    runtime.config.now?.() ?? Date.now(),
    inspectContinuations(runtime, store, activeTurnIdOf(view.projection)),
  );
}

export function parkSession(
  runtime: StepRuntime,
  store: SessionStore,
  wakeAt?: number,
): StepResult {
  const wait = waitOf(runtime, store);
  if (
    wait.kind === "runnable" &&
    (wait.continuation !== undefined || hasQueuedTurnInput(store.view()))
  )
    return { outcome: { kind: "continue" }, session: store.session() };
  const due = [wakeAt, wait.kind === "waiting" ? wait.wakeAt : undefined].filter(
    (at) => at !== undefined,
  );
  const earliest = due.length === 0 ? undefined : Math.min(...due);
  return {
    outcome: {
      kind: "waiting",
      ...(wait.kind === "waiting" &&
        wait.reasons.includes("person") && { hold: { kind: "request" } }),
      ...(earliest !== undefined && { wakeAt: earliest }),
    },
    session: store.session(),
  };
}

export async function openTurn(
  runtime: StepRuntime,
  store: SessionStore,
  opened: {
    readonly input: readonly HarnessModelMessage[];
    readonly message?: HarnessStepInput["message"];
    readonly deliveries?: HarnessStepInput["deliveries"];
  },
): Promise<StepResult | undefined> {
  const { config, ctx } = runtime;
  let failure: { readonly error: unknown } | undefined;
  try {
    const position = store.position();
    const trace = await runtime.instrumentation?.preparePreamble({
      sequence: position.sequence,
      sessionStarted: position.sessionStarted,
      traceContext: runtime.instrumentation?.traceContext,
      turnId: activeTurnId(position),
    });
    const { history } = store.session();
    await store.apply(
      receive(store.view(), {
        deliveries: opened.deliveries,
        predecessor: ctx?.get(SessionPredecessorKey),
        runtime: config.runtimeIdentity,
        trace,
      }),
      [...history, ...opened.input],
    );
  } catch (error) {
    failure = { error };
  }
  if (failure !== undefined) return failBoundaryEvent(runtime, store, failure.error);
  runtime.instrumentation?.setTurnId(store.position().turnId);
  return undefined;
}

export async function prepareModelCall(
  runtime: StepRuntime,
  store: SessionStore,
  preview: Prompt,
  onTurnContext?: (messages: readonly EveModelMessage[]) => void,
): Promise<StepResult | undefined> {
  throwIfTurnAborted(runtime.config.abortSignal);
  const conversation = validateHarnessModelMessages(withClientContext(preview));
  try {
    const turnContext = await evaluateStepValues(
      stepSourceOf(runtime, store),
      {
        abortSignal: runtime.config.abortSignal,
        conversation,
      },
      { evaluateTurnContext: onTurnContext !== undefined },
    );
    onTurnContext?.(turnContext);
  } catch (error) {
    if (!(error instanceof DefinitionFailedError)) throw error;
    return failTurn(runtime, store, error, "REACTION_FAILED");
  }
  return undefined;
}

export async function failTurnForEffect(
  runtime: StepRuntime,
  store: SessionStore,
): Promise<StepResult | undefined> {
  const reactionsKey = resolveKey("eve.reactions") as
    | ContextKey<{
        readonly intents?: readonly {
          readonly type: string;
          readonly turnId?: string;
          readonly reason?: string;
        }[];
      }>
    | undefined;
  const turnId = activeTurnIdOf(store.view().projection);
  if (reactionsKey === undefined || turnId === undefined) return undefined;
  const state = runtime.ctx.get(reactionsKey);
  const intents = state?.intents ?? [];
  const failure = intents.find((intent) => intent.type === "fail" && intent.turnId === turnId);
  if (failure?.reason === undefined) return undefined;
  runtime.ctx.set(reactionsKey, {
    ...state,
    intents: intents.filter((intent) => !(intent.type === "fail" && intent.turnId === turnId)),
  });
  return failTurn(runtime, store, new Error(failure.reason), "HOOK_FAILED");
}

export async function failTurn(
  runtime: StepRuntime,
  store: SessionStore,
  error: unknown,
  code: string,
  message = toErrorMessage(error),
): Promise<StepResult> {
  throwIfTurnAborted(runtime.config.abortSignal);
  runtime.instrumentation?.recordError(error);
  const errorId = createErrorId();
  log.error("turn failed", {
    code,
    error,
    errorId,
    sessionId: store.session().sessionId,
    turnId: activeTurnId(store.position()),
  });
  await store.apply(fail(store.view(), { code, details: { errorId }, message }));
  return {
    outcome: { kind: "settled", turn: { isError: true, output: message } },
    session: store.session(),
  };
}

export async function failBoundaryEvent(
  runtime: StepRuntime,
  store: SessionStore,
  error: unknown,
): Promise<StepResult> {
  throwIfTurnAborted(runtime.config.abortSignal);
  if (isDynamicModelSelectionError(error)) return failModelSelection(runtime, store, error);
  throw error;
}

export async function failModelSelection(
  runtime: StepRuntime,
  store: SessionStore,
  error: unknown,
): Promise<StepResult> {
  throwIfTurnAborted(runtime.config.abortSignal);
  if (isTurnCancellation(error)) throw error;
  runtime.instrumentation?.recordError(error);
  if (runtime.emit === undefined) throw error;

  const errorId = createErrorId();
  const message = toErrorMessage(error);
  log.error("model selection failed terminally", {
    error,
    errorId,
    sessionId: store.session().sessionId,
    turnId: activeTurnId(store.position()),
  });
  await store.apply(
    fail(store.view(), {
      code: "MODEL_SELECTION_FAILED",
      details: { errorId },
      message,
      terminal: true,
    }),
  );
  return {
    outcome: runtime.hasDelegatedCaller
      ? { kind: "ended", isError: true, output: message }
      : { kind: "ended", output: "" },
    session: store.session(),
  };
}
