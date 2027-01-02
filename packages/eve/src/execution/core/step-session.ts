import type { AlsContext } from "#context/container.js";
import { ContextKey, resolveKey } from "#context/key.js";
import {
  ParentSessionKey,
  ScheduleIdKey,
  SessionCallbackKey,
  SessionKey,
  SessionPredecessorKey,
} from "#context/keys.js";
import { LiveStepScopeKey } from "#context/live-step-scope.js";
import {
  DefinitionFailedError,
  isDynamicModelSelectionError,
  resolveStep,
  type CallInput,
  type HarnessStepDraft,
  type ModelChoice,
  type StepSource,
} from "#definitions/harness/stack.js";
import { CoreHostKey, resolveCoreHost, type ResolvedCoreHost } from "#context/core-host.js";
import {
  hasQueuedTurnInput,
  parkSession,
  waitFactsOf,
  waitOf,
  workingTaskIdsOf,
  type KernelConfig,
  type SessionStore,
  type StepRuntime,
} from "#execution/core/step-wait.js";
import { withClientContext, type Prompt } from "#execution/step/prompt.js";
import { type HarnessModelMessage, validateHarnessModelMessages } from "#harness/messages.js";
import type { EveModelMessage } from "#shared/eve-message.js";
import {
  applyTransition,
  dropClosedRecords,
  type Publish,
  sessionView,
  unchangedBy,
} from "#harness/session-machine/commit.js";
import { recordAppliedSession, type StepProjection } from "#harness/session-machine/current.js";
import { fail, receive } from "#harness/session-machine/transitions.js";
import { activeTurnId, turnPosition } from "#harness/session-machine/view.js";
import { isTurnCancellation, throwIfTurnAborted } from "#harness/turn-cancellation.js";
import type {
  HarnessEmitFn,
  HarnessSession,
  HarnessStepInput,
  StepInstrumentation,
  StepResult,
} from "#harness/types.js";
import { createErrorId, createLogger } from "#context/logging.js";
import { activeTurnIdOf } from "#protocol/session-projection.js";
import { toErrorMessage } from "#shared/errors.js";

const log = /*#__PURE__*/ createLogger("harness.step");

export {
  hasQueuedTurnInput,
  parkSession,
  waitFactsOf,
  waitOf,
  workingTaskIdsOf,
  type KernelConfig,
  type SessionStore,
  type StepRuntime,
};

export function stepSourceOf(
  runtime: Pick<StepRuntime, "config" | "ctx" | "endsTurn" | "finalReplyOnly" | "hostPorts">,
  store: Pick<SessionStore, "session" | "view">,
): StepSource & {
  readonly config: KernelConfig;
  readonly hostPorts: ResolvedCoreHost;
  readonly session: HarnessSession;
} {
  const { config, ctx, endsTurn, finalReplyOnly, hostPorts } = runtime;
  return {
    config,
    ctx,
    endsTurn,
    finalReplyOnly,
    hostPorts,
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

  const hostPorts = resolveCoreHost(input.config.hostPorts ?? {});
  if (ctx !== undefined) ctx.setVirtualContext(CoreHostKey, hostPorts);

  const runtime: StepRuntime = {
    config: input.config,
    consumeDeferCallerSteeredClear: input.consumeDeferCallerSteeredClear ?? (() => false),
    ctx,
    emit: input.emit,
    endsTurn: !hasDelegatedCaller && input.session.outputSchema === undefined,
    finalReplyOnly: hasDelegatedCaller || ctx?.get(ScheduleIdKey) !== undefined,
    hasDelegatedCaller,
    hostPorts,
    instrumentation: input.instrumentation,
    isFrameworkTool: input.isFrameworkTool,
    setFrameworkTools: input.setFrameworkTools,
  };

  if (ctx !== undefined) ctx.setVirtualContext(LiveStepScopeKey, { runtime, store });

  return { runtime, store };
}

export async function openTurn(
  runtime: StepRuntime,
  store: SessionStore,
  opened: {
    readonly input: readonly HarnessModelMessage[];
    readonly message?: HarnessStepInput["message"];
    readonly metadata?: HarnessStepInput["metadata"];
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
        ...(opened.metadata !== undefined && { metadata: opened.metadata }),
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
  const openedTurnId = store.position().turnId;
  const persistedMeta =
    openedTurnId !== undefined
      ? store.view().projection.view.turns[openedTurnId]?.metadata
      : undefined;
  if (persistedMeta !== undefined && ctx !== undefined) {
    const curSession = ctx.get(SessionKey);
    if (curSession !== undefined) {
      ctx.setVirtualContext(SessionKey, {
        ...curSession,
        turn: { ...curSession.turn, metadata: persistedMeta },
      });
    }
  }
  runtime.instrumentation?.setTurnId(openedTurnId);
  return undefined;
}

export async function prepareModelCall(
  runtime: StepRuntime,
  store: SessionStore,
  preview: Prompt,
  onTurnContext?: (messages: readonly EveModelMessage[]) => void,
  options?: {
    readonly call?: CallInput;
    readonly onModelChosen?: (choice: ModelChoice | undefined) => void;
  },
): Promise<{ readonly draft: HarnessStepDraft } | { readonly failed: StepResult }> {
  throwIfTurnAborted(runtime.config.abortSignal);
  const conversation = validateHarnessModelMessages(withClientContext(preview));
  const step = stepSourceOf(runtime, store);
  const evaluate = {
    abortSignal: runtime.config.abortSignal,
    conversation,
  };
  try {
    const { draft, turnContext } = await resolveStep(step, {
      ...(options?.call !== undefined && { call: options.call }),
      evaluate,
      evaluateTurnContext: onTurnContext !== undefined,
      ...(options?.onModelChosen !== undefined && { onModelChosen: options.onModelChosen }),
    });
    onTurnContext?.(turnContext);
    return { draft };
  } catch (error) {
    if (!(error instanceof DefinitionFailedError)) throw error;
    return { failed: await failTurn(runtime, store, error, "REACTION_FAILED") };
  }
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

async function applyFailure(
  runtime: StepRuntime,
  store: SessionStore,
  error: unknown,
  code: string,
  logMsg: string,
  message: string,
  terminal?: true,
): Promise<void> {
  runtime.instrumentation?.recordError(error);
  const errorId = createErrorId();
  log.error(logMsg, {
    ...(!terminal && { code }),
    error,
    errorId,
    sessionId: store.session().sessionId,
    turnId: activeTurnId(store.position()),
  });
  await store.apply(
    fail(store.view(), { code, details: { errorId }, message, ...(terminal && { terminal }) }),
  );
}

export async function failTurn(
  runtime: StepRuntime,
  store: SessionStore,
  error: unknown,
  code: string,
  message = toErrorMessage(error),
): Promise<StepResult> {
  throwIfTurnAborted(runtime.config.abortSignal);
  if (store.session().outputSchema !== undefined) {
    store.setSession({ ...store.session(), outputSchema: undefined });
  }
  await applyFailure(runtime, store, error, code, "turn failed", message);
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
  if (runtime.emit === undefined) {
    runtime.instrumentation?.recordError(error);
    throw error;
  }
  const message = toErrorMessage(error);
  await applyFailure(
    runtime,
    store,
    error,
    "MODEL_SELECTION_FAILED",
    "model selection failed terminally",
    message,
    true,
  );
  return {
    outcome: runtime.hasDelegatedCaller
      ? { isError: true, kind: "ended", output: message }
      : { kind: "ended", output: "" },
    session: store.session(),
  };
}
