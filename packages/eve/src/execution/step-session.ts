import type { ModelMessage } from "ai";

import type { AlsContext, ContextContainer } from "#context/container.js";
import {
  ParentSessionKey,
  ScheduleIdKey,
  SessionCallbackKey,
  SessionPredecessorKey,
} from "#context/keys.js";
import { takeTurnFailure } from "#definitions/intents.js";
import { DefinitionFailedError } from "#definitions/kernel.js";
import { isDynamicModelSelectionError } from "#definitions/model.js";
import { evaluateStepValues, type StepSource } from "#definitions/step.js";
import { runnableProgram } from "#execution/code-mode/programs.js";
import { resolvedCoreHost, type ResolvedCoreHost } from "#execution/core-host.js";
import { withClientContext, type Prompt } from "#execution/step/prompt.js";
import { type HarnessModelMessage, validateHarnessModelMessages } from "#harness/messages.js";
import {
  applyTransition,
  dropClosedRecords,
  type Publish,
  sessionView,
  type Transition,
  unchangedBy,
} from "#harness/session-machine/commit.js";
import { recordAppliedSession, type StepProjection } from "#harness/session-machine/current.js";
import { fail, receive } from "#harness/session-machine/transitions.js";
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
  KernelConfig,
  SessionPublication,
  StepFn,
  StepInstrumentation,
  StepResult,
} from "#harness/types.js";
import { createErrorId, createLogger } from "#internal/logging.js";
import { decidePark, resumesOnPerson } from "#kernel/park.js";
import { activeTurnIdOf } from "#protocol/session-projection.js";
import { toErrorMessage } from "#shared/errors.js";

const log = createLogger("harness.step");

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
  readonly runStep: StepFn;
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
  readonly runStep: StepFn;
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
    hostPorts: resolvedCoreHost(),
    instrumentation: input.instrumentation,
    isFrameworkTool: input.isFrameworkTool,
    runStep: input.runStep,
    setFrameworkTools: input.setFrameworkTools,
  };

  return { runtime, store };
}

export function hasQueuedTurnInput(view: SessionView): boolean {
  const queued = view.turn.queued;
  return (
    queued !== undefined &&
    (queued.message !== undefined ||
      (queued.context?.length ?? 0) > 0 ||
      queued.outputSchema !== undefined ||
      (queued.runtimeActionResults?.length ?? 0) > 0)
  );
}

export function isSessionBlocked(view: SessionView, state: HarnessSession["state"]): boolean {
  return (
    resumesOnPerson(ownOpenRequestIds(view), view.signIns.length > 0) ||
    runtimeWait(state) !== undefined
  );
}

export function parkSession(
  runtime: Pick<StepRuntime, "runStep">,
  store: SessionStore,
  wakeAt?: number,
): StepResult {
  const view = store.view();
  const outcome = decidePark({
    hasQueuedTurnInput: hasQueuedTurnInput(view),
    hasRunnableContinuation:
      runnableProgram(view.turn, activeTurnIdOf(view.projection)) !== undefined,
    hasSignIns: view.signIns.length > 0,
    ownOpenRequestIds: ownOpenRequestIds(view),
    tables: view.projection.view,
  });
  if (outcome === "continue") return { next: runtime.runStep, session: store.session() };
  if (outcome === "hold_request") {
    return {
      held: { kind: "request" },
      next: null,
      session: store.session(),
      ...(wakeAt !== undefined && { wakeAt }),
    };
  }
  return {
    next: null,
    session: store.session(),
    ...(wakeAt !== undefined && { wakeAt }),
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
): Promise<StepResult | undefined> {
  throwIfTurnAborted(runtime.config.abortSignal);
  const conversation = validateHarnessModelMessages(withClientContext(preview));
  try {
    await evaluateStepValues(stepSourceOf(runtime, store), {
      abortSignal: runtime.config.abortSignal,
      conversation,
    });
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
  const reason = takeTurnFailure(runtime.ctx as ContextContainer);
  if (reason === undefined) return undefined;
  return failTurn(runtime, store, new Error(reason), "HOOK_FAILED");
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
    next: null,
    session: store.session(),
    settledTurn: { isError: true, output: message },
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
    next: runtime.hasDelegatedCaller
      ? { done: true, isError: true, output: message }
      : { done: true, output: "" },
    session: store.session(),
  };
}
