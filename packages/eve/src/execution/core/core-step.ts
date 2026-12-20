import {
  ContextContainer,
  contextStorage,
  isActiveContext,
  runWithIsolatedAsyncContext,
} from "#context/container.js";
import { ContextKey } from "#context/key.js";
import { BUNDLE_CONTEXT_KEY_NAME, SESSION_AGENT_CONTEXT_KEY_NAME } from "#context/key-names.js";
import {
  AgentIdentityKey,
  AuthKey,
  CapabilitiesKey,
  InitiatorAuthKey,
  LiveCacheScopeKey,
  ParentSessionKey,
  PendingDataPublicationsKey,
  SessionIdKey,
  SessionKey,
  SessionPredecessorKey,
  SteeredByKey,
  UploadPolicyKey,
  type AgentIdentity,
} from "#context/keys.js";
import type { SessionAuthContext } from "#shared/session-types.js";
import type { UploadPolicy } from "#shared/upload-policy.js";

export const AnswerRespondersKey = new ContextKey<
  Readonly<Record<string, SessionAuthContext | null>>
>("eve.answerResponders");

export const RelayedAuthorizationCallbacksKey = /*#__PURE__*/ new ContextKey<
  readonly AuthorizationCallbackInput[]
>("eve.relayedAuthorizationCallbacks");

export function recordAnswerResponders(
  ctx: Pick<ContextContainer, "get" | "set">,
  view: Pick<ReturnType<typeof currentProjection>["view"], "interactions" | "responses">,
  answers: readonly {
    readonly interactionId: string;
    readonly responder?: SessionAuthContext | null;
    readonly responseId: string;
  }[],
  defaultResponder: SessionAuthContext | null,
): void {
  if (answers.length === 0) return;
  const map = new Map<string, SessionAuthContext | null>(
    Object.entries(ctx.get(AnswerRespondersKey) ?? {}),
  );
  const liveIds = new Set<string>();
  for (const response of Object.values(view.responses)) {
    if (view.interactions[response.interactionId]?.status === "open") {
      liveIds.add(response.responseId);
    }
  }
  for (const answer of answers) {
    map.set(
      answer.responseId,
      answer.responder !== undefined ? answer.responder : defaultResponder,
    );
    if (view.interactions[answer.interactionId]?.status === "open") {
      liveIds.add(answer.responseId);
    }
  }
  const kept = new Map<string, SessionAuthContext | null>();
  const closed: [string, SessionAuthContext | null][] = [];
  for (const [id, responder] of map.entries()) {
    if (liveIds.has(id)) kept.set(id, responder);
    else closed.push([id, responder]);
  }
  for (const [id, responder] of closed.slice(-32)) kept.set(id, responder);
  ctx.set(AnswerRespondersKey, Object.fromEntries(kept));
}
import {
  assertCompatibleStateLayout,
  deserializeValidatedCoreEntries,
  serializeCoreEntries,
  STATE_LAYOUT_KEY,
} from "#context/serialize.js";
import { hasStage, runHarnessObservers, type HarnessStack } from "#definitions/harness/stack.js";
import { compactHistory } from "#execution/compaction/control.js";
import type { ContinuationDriver } from "#execution/core/continuation-driver.js";
import { withCoreHost, type HostPorts, type StepLifecycleScope } from "#context/core-host.js";
import { clearSession, createKernel } from "#execution/core/kernel-host.js";
import { runSlice } from "#execution/core/model-call-batching.js";
import { waitOf } from "#execution/core/step-session.js";
import { withToolStartCheckpoint } from "#execution/tool-port/call-executor.js";
import { activeStepAdmission } from "#kernel/admission.js";
import { omitClientContext, readClientContext } from "#shared/client-context.js";
import { inputTextKey } from "#shared/input-text.js";
import {
  createUserMessage,
  mergeUploadPolicies,
  normalizeMessage,
  userContentOf,
} from "#harness/messages.js";
import {
  applyTransition,
  dropClosedRecords,
  sessionView,
  unchangedBy,
} from "#harness/session-machine/commit.js";
import {
  appliedSession,
  currentProjection,
  enterSessionProjection,
  foldPublication,
  recordAppliedSession,
  saveSessionProjection,
} from "#harness/session-machine/current.js";
import { commitDataFact } from "#harness/session-machine/data.js";
import { admitDeliveries, endSession } from "#harness/session-machine/deliveries.js";
import { changeHistory } from "#harness/session-machine/history.js";
import {
  cancel,
  controlDeliveryFor,
  fail,
  interruptStartedCalls,
} from "#harness/session-machine/transitions.js";
import { activeTurnId, isBetweenTurns, turnPosition } from "#harness/session-machine/view.js";
import { announceWaiting } from "#harness/session-machine/waiting.js";
import {
  isTurnCancellation,
  throwIfTurnAborted,
  TurnCancelledError,
} from "#harness/turn-cancellation.js";
import {
  principalOf,
  resolvePostDeliverPrincipal,
  resolvePreDeliverPrincipal,
} from "#kernel/principal.js";
import {
  MAX_TURN_INTERRUPTIONS,
  turnInterruptions,
  withTurnInterruptions,
} from "#kernel/session-state.js";
import { activeTurnIdOf } from "#protocol/session-projection.js";
import { copyView } from "#protocol/session-projection/fold.js";
import { openRequests } from "#protocol/session-projection/reader.js";
import type {
  AuthorizationCallbackInput,
  HarnessSession,
  HarnessStepInput,
  KernelConfig,
  SessionPublication,
  StepOutcome,
} from "#harness/types.js";
import { createLogger } from "#context/logging.js";
import type { SessionEvent } from "#protocol/session-event.js";
import type { SessionUsageLimitSetting } from "#shared/agent-definition.js";
import type { SessionCapabilities } from "#shared/session-types.js";

const log = /*#__PURE__*/ createLogger("execution.core-step");

const EMPTY_HOST_PORTS: HostPorts = {};

const RESPONDER_STEER_DISALLOWED_FIELDS: ReadonlySet<string> = new Set([
  "message",
  "context",
  "history",
  "outputSchema",
  "preserveAuthAttributes",
  "turnPolicy",
  "uploadPolicy",
  "frameworkMessageKind",
]);

export function stripResponderSteerInput(input: HarnessStepInput): HarnessStepInput {
  const withoutClientContext = omitClientContext(input) as HarnessStepInput &
    Record<string, unknown>;
  const { [inputTextKey]: _inputText, ...withoutInputText } = withoutClientContext;
  const { deliveries, ...rest } = withoutInputText as HarnessStepInput;
  const stripped: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(rest)) {
    if (!RESPONDER_STEER_DISALLOWED_FIELDS.has(key)) stripped[key] = value;
  }
  return {
    ...stripped,
    ...(deliveries !== undefined && {
      deliveries: deliveries.map(({ deliveryId }) => ({ deliveryId, parts: [] })),
    }),
  } as HarnessStepInput;
}

export type CoreStop = "cancel" | { readonly code: string; readonly message: string };

export type CoreControl = "clear" | "compact" | { readonly kind: "end"; readonly reason?: string };

export interface CoreSnapshot {
  readonly activeUploadPolicy?: UploadPolicy;
  readonly session: HarnessSession;
  readonly serializedContext: Record<string, unknown>;
  readonly react: (facts: readonly SessionEvent[]) => Promise<void>;
}

export interface CoreStepInput {
  readonly agentIdentity?: AgentIdentity;
  readonly harness: HarnessStack;
  readonly cacheScope?: string;
  readonly defaultSettings?: KernelConfig["defaultSettings"];
  readonly eagerToolExecution?: boolean;
  readonly resolveModel: KernelConfig["resolveModel"];
  readonly sessionUsageLimit?: SessionUsageLimitSetting;
  readonly continuations?: readonly ContinuationDriver[];
  readonly externalUsage?: KernelConfig["externalUsage"];
  readonly hostPorts?: HostPorts;
  readonly capabilities?: SessionCapabilities;
  readonly abortSignal?: AbortSignal;
  readonly steeringSignal?: AbortSignal;
  readonly session: HarnessSession;
  readonly serializedContext?: Record<string, unknown>;
  readonly input?: HarnessStepInput;
  readonly onEvent?: (
    publication: SessionPublication,
    messages?: readonly import("ai").ModelMessage[],
  ) => Promise<void> | void;
  readonly checkpoint?: (snapshot: CoreSnapshot) => Promise<void>;
  readonly control?: CoreControl;
  readonly stop?: CoreStop;
  readonly uploadPolicy?: UploadPolicy;
  readonly now?: () => number;
  readonly maxSteps?: number;
  readonly priority?: "foreground" | "background";
}

export interface CoreStepResult extends CoreSnapshot {
  readonly outcome: StepOutcome;
  readonly stepsRun: number;
  readonly cancelled?: true;
  readonly idleWakeAt?: number;
}

const DEFAULT_MAX_CORE_STEPS = 50;
const TURN_INTERRUPTED: CoreStop = {
  code: "STEP_INTERRUPTED",
  message: "This turn was interrupted too many times to continue.",
};

async function settleInterruptedCalls(
  ctx: ContextContainer,
  from: HarnessSession,
  publish: (publication: SessionPublication) => Promise<void>,
  continuations: readonly ContinuationDriver[] | undefined,
): Promise<{ readonly exhausted: boolean; readonly session: HarnessSession }> {
  const interrupted = interruptStartedCalls(
    sessionView(currentProjection(ctx), from.state),
    continuations,
  );
  if (interrupted === undefined) return { exhausted: false, session: from };
  const session = await applyTransition(from, interrupted, publish);
  const turnId = activeTurnIdOf(currentProjection(ctx));
  if (turnId === undefined) return { exhausted: false, session };
  const count = turnInterruptions(session.state, turnId) + 1;
  return {
    exhausted: count > MAX_TURN_INTERRUPTIONS,
    session: withTurnInterruptions(session, turnId, count),
  };
}

export async function runCoreStep(input: CoreStepInput): Promise<CoreStepResult> {
  const hostPorts = input.hostPorts ?? EMPTY_HOST_PORTS;
  const stepLifecycle = hostPorts.stepLifecycle;
  const execute = async (): Promise<CoreStepResult> => {
    const stack = input.harness;
    const ctx = await hydrateCoreContext(input.serializedContext, stepLifecycle?.seedContext);
    ctx.set(SessionIdKey, input.session.sessionId);
    if (input.agentIdentity !== undefined) {
      ctx.setVirtualContext(AgentIdentityKey, input.agentIdentity);
    }
    if (input.cacheScope !== undefined) {
      ctx.setVirtualContext(LiveCacheScopeKey, input.cacheScope);
    }
    if (input.capabilities !== undefined) {
      ctx.set(CapabilitiesKey, input.capabilities);
    }

    const hookCancellation = new AbortController();
    const effectiveAbortSignal =
      input.abortSignal === undefined
        ? hookCancellation.signal
        : AbortSignal.any([input.abortSignal, hookCancellation.signal]);

    let currentHistory: readonly import("ai").ModelMessage[] = input.session.history;
    let lifecycleScope: StepLifecycleScope | undefined;

    const flushPendingData = async (messages?: readonly import("ai").ModelMessage[]) => {
      const pendingData = ctx.get(PendingDataPublicationsKey);
      if (pendingData === undefined || pendingData.length === 0) return;
      const queued = pendingData.splice(0);
      if (currentProjection(ctx).view.session.status === "ended") return;
      for (const { data, scope } of queued) {
        const dataEvent = foldPublication(ctx, commitDataFact(data, scope));
        await input.onEvent?.(dataEvent, messages);
      }
    };

    const publish = async (
      publication: SessionPublication,
      messages?: readonly import("ai").ModelMessage[],
    ) => {
      if (messages !== undefined) currentHistory = messages;
      await flushPendingData(messages);
      const materialized = foldPublication(ctx, publication);
      await input.onEvent?.(materialized, messages);
      if (stepLifecycle?.onPublish !== undefined) {
        const events = Array.isArray(materialized) ? materialized : [materialized];
        const ends = events.some(
          (event) => event.type === "turn.settled" || event.type === "session.ended",
        );
        const canCancel = !ends && input.control === undefined;
        await stepLifecycle.onPublish({
          abortSignal: effectiveAbortSignal,
          cancelTurn: canCancel
            ? ({ reason }) => hookCancellation.abort(new TurnCancelledError(reason))
            : undefined,
          ctx,
          harness: stack,
          history: currentHistory,
          publication: materialized,
          view: currentProjection(ctx).view,
        });
        await flushPendingData(messages);
        if (canCancel) throwIfTurnAborted(hookCancellation.signal);
      }
    };
    const snapshot = (session: HarnessSession): CoreSnapshot => ({
      activeUploadPolicy: isBetweenTurns(currentProjection(ctx))
        ? undefined
        : ctx.get(UploadPolicyKey),
      react: (facts) =>
        reactTo(ctx, stack, facts, session.history, !isActiveContext(ctx), input.priority),
      serializedContext: serializeCoreContext(ctx),
      session: dropClosedRecords(saveSessionProjection(session, ctx), currentProjection(ctx)),
    });
    const runCheckpoint =
      input.checkpoint === undefined
        ? undefined
        : async (session: HarnessSession) => {
            await lifecycleScope?.checkpoint?.(session);
            await input.checkpoint!(snapshot(session));
          };

    const kernelConfig: KernelConfig = {
      abortSignal: effectiveAbortSignal,
      ...(hostPorts.backgroundTasks !== undefined && {
        backgroundTasks: hostPorts.backgroundTasks,
      }),
      capabilities: input.capabilities,
      checkpoint: runCheckpoint,
      continuations: input.continuations,
      ctx,
      ...(input.defaultSettings !== undefined && { defaultSettings: input.defaultSettings }),
      eagerToolExecution: input.eagerToolExecution === true,
      externalUsage: input.externalUsage,
      handleEvent: publish,
      harness: stack,
      hostPorts,
      now: input.now,
      resolveModel: input.resolveModel,
      sessionUsageLimit: input.sessionUsageLimit,
      steeringSignal: input.steeringSignal,
    };

    let session = input.session;
    let effectiveInput = input.input;
    let slice!: Awaited<ReturnType<typeof runSlice>>;
    let cancelled = false as boolean;
    let computedIdleWakeAt: number | undefined;

    await contextStorage.run(ctx, async () => {
      enterSessionProjection(ctx, session.state);
      const beforeView = copyView(currentProjection(ctx).view);
      const proj = currentProjection(ctx);
      const prevAuth = ctx.get(AuthKey);
      const prevSteered = ctx.get(SteeredByKey);
      const hadInit = ctx.has(InitiatorAuthKey);
      const between = isBetweenTurns(proj);
      const open = openRequests(proj.view);
      const openIds = new Set(open.map((r) => r.interactionId));
      const rawAnswers = effectiveInput?.answers;
      let hasMatchingAnswers = false;
      let hasConvertedStaleAnswers = false;
      let ignoredDroppedAnswerDelivery = false;
      if (rawAnswers !== undefined && rawAnswers.length > 0 && effectiveInput !== undefined) {
        if (
          !between &&
          activeStepAdmission(effectiveInput, prevAuth, open, readClientContext(effectiveInput)) !==
            "steer"
        ) {
          effectiveInput = stripResponderSteerInput(effectiveInput);
        }
        const explicitResponder = effectiveInput.auth;
        const matched = rawAnswers.filter((a) => openIds.has(a.interactionId));
        const stale = rawAnswers.filter((a) => !openIds.has(a.interactionId));
        hasMatchingAnswers = matched.length > 0;
        if (stale.length > 0) {
          const keptStale = stale.filter((a) => {
            if (proj.view.interactions[a.interactionId] === undefined) return false;
            const responder = a.responder !== undefined ? a.responder : (explicitResponder ?? null);
            if (between) {
              return (
                (explicitResponder !== undefined &&
                  principalOf(responder) === principalOf(explicitResponder)) ||
                (explicitResponder === undefined && (prevAuth === undefined || prevAuth === null))
              );
            }
            return responder !== null && principalOf(responder) === principalOf(prevAuth);
          });
          hasConvertedStaleAnswers = !hasMatchingAnswers && keptStale.length > 0;
          const nextAnswers = [...matched, ...keptStale];
          if (nextAnswers.length > 0) {
            effectiveInput = { ...effectiveInput, answers: nextAnswers };
          } else {
            const { answers: _dropped, ...rest } = effectiveInput;
            effectiveInput = rest;
            ignoredDroppedAnswerDelivery =
              rest.message === undefined &&
              (rest.context === undefined || rest.context.length === 0) &&
              (rest.runtimeActionResults === undefined || rest.runtimeActionResults.length === 0) &&
              (rest.history === undefined || rest.history.length === 0);
          }
        }
      }
      const hasMsg =
        hasConvertedStaleAnswers ||
        effectiveInput?.message !== undefined ||
        (effectiveInput?.context !== undefined && effectiveInput.context.length > 0);
      const position = turnPosition(proj);
      const base = {
        deliveryAuth: effectiveInput?.auth,
        deliverySteeredBy: effectiveInput?.steeredBy,
        hasDelivery:
          effectiveInput !== undefined &&
          (hasMsg || hasMatchingAnswers || (effectiveInput.deliveries?.length ?? 0) > 0),
        preserveAuthAttributes: effectiveInput?.preserveAuthAttributes,
        principalPolicy: effectiveInput?.principalPolicy ?? ("match" as const),
        previousAuth: prevAuth,
        previousSteeredBy: prevSteered,
        sessionStarted: position.sessionStarted,
        startedBetweenTurns: between,
      };
      const pre = resolvePreDeliverPrincipal({
        ...base,
        hasMessagePayload: hasMsg,
        hasOpenApproval: !between && open.some((r) => r.request.kind === "approval"),
      });
      if (effectiveInput?.initiator !== undefined && !hadInit) {
        ctx.set(InitiatorAuthKey, effectiveInput.initiator);
      } else if (pre.setInitiator !== undefined && !hadInit) {
        ctx.set(InitiatorAuthKey, pre.setInitiator);
      }
      const preAuth = pre.turnAuth === undefined ? prevAuth : pre.turnAuth;
      const post = resolvePostDeliverPrincipal({
        ...base,
        currentAuth: preAuth,
        deferCallerSteeredClear: pre.deferCallerSteeredClear,
        hadInitiator: hadInit,
        hasAnswers: hasMatchingAnswers && !hasMsg,
        ignoredActiveDelivery: false,
        resolvedHasMessage: hasMsg,
      });
      if (post.clearInitiator) ctx.delete(InitiatorAuthKey);
      const auth = post.turnAuth === undefined ? (preAuth ?? null) : post.turnAuth;
      ctx.set(AuthKey, auth);
      const steered = post.steeredBy ?? pre.steeredBy ?? effectiveInput?.steeredBy;
      if (steered !== undefined) {
        if (steered.length === 0) ctx.delete(SteeredByKey);
        else ctx.set(SteeredByKey, steered);
      }
      const currentSteeredBy = ctx.get(SteeredByKey);
      const parent = ctx.get(ParentSessionKey);
      const predecessor = ctx.get(SessionPredecessorKey);
      ctx.setVirtualContext(SessionKey, {
        auth: {
          current: auth,
          initiator: ctx.has(InitiatorAuthKey) ? (ctx.get(InitiatorAuthKey) ?? null) : auth,
          ...(currentSteeredBy !== undefined &&
            currentSteeredBy.length > 0 && { steeredBy: currentSteeredBy }),
        },
        ...(parent !== undefined && { parent }),
        ...(predecessor !== undefined && { predecessor }),
        sessionId: input.session.sessionId,
        turn: { id: activeTurnId(position), sequence: position.sequence },
      });
      const effectiveUploadPolicy = between
        ? effectiveInput?.uploadPolicy
        : mergeUploadPolicies(input.uploadPolicy, effectiveInput?.uploadPolicy);
      if (effectiveUploadPolicy !== undefined) {
        ctx.setVirtualContext(UploadPolicyKey, effectiveUploadPolicy);
        if (effectiveInput !== undefined && effectiveInput.uploadPolicy !== effectiveUploadPolicy) {
          effectiveInput = { ...effectiveInput, uploadPolicy: effectiveUploadPolicy };
        }
      }
      if (hasMatchingAnswers && effectiveInput?.answers !== undefined) {
        const explicitResponder = effectiveInput.auth;
        if (explicitResponder !== undefined) {
          effectiveInput = {
            ...effectiveInput,
            answers: effectiveInput.answers.map((a) =>
              a.responder === undefined ? { ...a, responder: explicitResponder } : a,
            ),
          };
        }
        recordAnswerResponders(ctx, proj.view, effectiveInput.answers!, explicitResponder ?? null);
      }

      const wasEnded = beforeView.session.status === "ended";
      const incomingAuthCallbacks = effectiveInput?.authorizationCallbacks;
      const authStep = hostPorts.authorization?.consumeCallbacks?.({
        ctx,
        input: effectiveInput,
        session,
      });
      if (authStep !== undefined) {
        session = authStep.session;
        effectiveInput = authStep.stepInput;
        currentHistory = session.history;
      }
      if (stepLifecycle?.openStep !== undefined) {
        lifecycleScope = await stepLifecycle.openStep({
          abortSignal: effectiveAbortSignal,
          ctx,
          harness: stack,
          input: effectiveInput,
          now: input.now,
          session,
        });
        session = lifecycleScope.session;
        if ("stepInput" in lifecycleScope) {
          effectiveInput = lifecycleScope.stepInput;
        }
        currentHistory = session.history;
      }

      const signInCompletions = lifecycleScope?.signInCompletions ?? authStep?.signInCompletions;
      if (incomingAuthCallbacks !== undefined && incomingAuthCallbacks.length > 0) {
        const matchedAttemptIds = new Set(
          (signInCompletions?.challenges ?? []).map((challenge) => challenge.attemptId),
        );
        const unmatched = incomingAuthCallbacks.filter(
          (cb) => !matchedAttemptIds.has(cb.attemptId),
        );
        if (unmatched.length > 0) {
          const openRelayed = Object.values(
            sessionView(currentProjection(ctx), input.session.state).projection.view.interactions,
          ).filter(
            (row) =>
              row.status === "open" && row.request.kind === "sign-in" && row.origin !== undefined,
          );
          const matchesOpen = (cb: (typeof unmatched)[number]) =>
            openRelayed.some(
              (row) =>
                row.origin?.interactionId === cb.attemptId ||
                row.interactionId === cb.attemptId ||
                (row.request.kind === "sign-in" && row.request.signIn?.name === cb.connectionName),
            );
          const relevant = unmatched.filter(matchesOpen);
          if (relevant.length > 0) {
            const existing = (ctx.get(RelayedAuthorizationCallbacksKey) ?? []).filter(matchesOpen);
            const incomingIds = new Set(relevant.map((cb) => cb.attemptId));
            ctx.set(RelayedAuthorizationCallbacksKey, [
              ...existing.filter((cb) => !incomingIds.has(cb.attemptId)),
              ...relevant,
            ]);
          }
        }
      }
      const activeKernelConfig: KernelConfig =
        signInCompletions === undefined ? kernelConfig : { ...kernelConfig, signInCompletions };
      const activeStep = createKernel(activeKernelConfig);

      const runBody = async (): Promise<void> => {
        const activeContinuations = activeKernelConfig.continuations;
        const cancelContinuations = async (from: HarnessSession): Promise<HarnessSession> => {
          if (!activeContinuations?.length) return from;
          const pending = sessionView(currentProjection(ctx), from.state).turn.continuations ?? [];
          if (pending.length === 0) return from;
          return (
            await createKernel({
              ...activeKernelConfig,
              control: async (runtime, store) => {
                for (const { callId, kind } of [...pending].reverse()) {
                  await activeContinuations
                    .find((d) => d.kind === kind)
                    ?.cancel(runtime, store, callId);
                }
                return { outcome: { kind: "idle" }, session: store.session() };
              },
            })(from)
          ).session;
        };
        const recovery =
          input.stop === undefined && (input.control === undefined || input.control === "compact")
            ? await settleInterruptedCalls(ctx, session, publish, activeContinuations)
            : { exhausted: false, session };
        session = recovery.session;
        const endNow = async (
          from: HarnessSession,
          cause: { readonly hook: string } | { readonly policy: string } | undefined,
          stepsRun: number,
        ) => {
          const current = await cancelContinuations(from);
          const projection = currentProjection(ctx);
          const view = sessionView(projection, current.state);
          const ended =
            projection.view.session.status === "ended"
              ? current
              : await applyTransition(
                  current,
                  unchangedBy(
                    endSession(
                      projection,
                      cause !== undefined
                        ? { cause, outcome: "completed" }
                        : { control: controlDeliveryFor(view), outcome: "completed" },
                    ),
                    { batches: [], remembered: view.turn.remembered },
                  ),
                  publish,
                );
          slice = {
            outcome: { kind: "ended", output: undefined },
            session: saveSessionProjection(ended, ctx),
            stepsRun,
          };
        };
        if (input.control !== undefined) {
          if (currentProjection(ctx).view.session.status === "ended") {
            slice = {
              outcome: { kind: "ended", output: undefined },
              session: saveSessionProjection(session, ctx),
              stepsRun: 0,
            };
            return;
          }
          if (typeof input.control === "object") {
            const { reason } = input.control;
            await endNow(
              session,
              reason !== undefined && reason.length > 0 ? { policy: reason } : undefined,
              0,
            );
            return;
          }
          let current = input.control === "clear" ? await cancelContinuations(session) : session;
          if (!turnPosition(currentProjection(ctx)).sessionStarted) {
            current = await applyTransition(
              current,
              unchangedBy(
                admitDeliveries([], { start: {} }),
                sessionView(currentProjection(ctx), current.state).turn,
              ),
              publish,
            );
          }
          const controlled = await createKernel({
            ...activeKernelConfig,
            control:
              input.control === "clear"
                ? clearSession
                : async (runtime, store) => {
                    const compacted = await compactHistory(runtime, store);
                    if (compacted.outcome.kind !== "idle") return compacted;
                    const wait = waitOf(runtime, store);
                    return wait.kind === "runnable"
                      ? { outcome: { kind: "continue" }, session: compacted.session }
                      : wait.kind === "waiting"
                        ? {
                            outcome: { kind: "waiting", wakeAt: wait.wakeAt },
                            session: compacted.session,
                          }
                        : compacted;
                  },
          })(current);
          slice = {
            outcome: controlled.outcome,
            session: saveSessionProjection(controlled.session, ctx),
            stepsRun: 0,
          };
          return;
        }
        const stopWith = async (stop: CoreStop, from: HarnessSession) => {
          const current = stop === "cancel" ? await cancelContinuations(from) : from;
          const view = sessionView(currentProjection(ctx), current.state);
          const stopped = await applyTransition(
            current,
            stop === "cancel" ? cancel(view) : fail(view, stop),
            publish,
          );
          const { outputSchema: _clearedSchema, ...settled } = saveSessionProjection(stopped, ctx);
          slice = {
            outcome: {
              kind: "settled",
              ...(stop !== "cancel" && { turn: { isError: true, output: stop.message } }),
            },
            session: settled,
            stepsRun: 0,
          };
        };
        if (effectiveInput?.deliveries !== undefined && effectiveInput.deliveries.length > 0) {
          const projection = currentProjection(ctx);
          const fresh = effectiveInput.deliveries.filter(
            (d) => projection.view.deliveries[d.deliveryId] === undefined,
          );
          if (fresh.length > 0) {
            try {
              session = await applyTransition(
                session,
                unchangedBy(
                  admitDeliveries(
                    fresh.map((d) => ({
                      deliveryId: d.deliveryId,
                      ...(ignoredDroppedAnswerDelivery && {
                        ignored: { reason: "unknown-or-unauthorized-response" },
                      }),
                    })),
                    turnPosition(projection).sessionStarted ? {} : { start: {} },
                  ),
                  sessionView(projection, session.state).turn,
                ),
                publish,
              );
            } catch (error) {
              if (!isTurnCancellation(error)) throw error;
              cancelled = true;
              await stopWith("cancel", session);
              return;
            }
          }
          if (ignoredDroppedAnswerDelivery) {
            effectiveInput = undefined;
          }
        }
        if (input.stop === "cancel") cancelled = true;
        if (input.stop !== undefined) return await stopWith(input.stop, session);
        if (recovery.exhausted) return await stopWith(TURN_INTERRUPTED, session);
        recordAppliedSession(ctx, session);
        const sliceOf = () =>
          runSlice({
            initialInput: effectiveInput,
            initialSession:
              effectiveInput?.outputSchema !== undefined
                ? { ...session, outputSchema: effectiveInput.outputSchema }
                : session,
            maxSteps: input.maxSteps ?? DEFAULT_MAX_CORE_STEPS,
            runStep: ({ session: current, stepInput }) => activeStep(current, stepInput),
            steeringSignal: input.steeringSignal,
          });
        try {
          slice = await (runCheckpoint === undefined
            ? sliceOf()
            : withToolStartCheckpoint(
                () => runCheckpoint(appliedSession<HarnessSession>(ctx) ?? session),
                sliceOf,
              ));
        } catch (error) {
          if (!isTurnCancellation(error) && effectiveAbortSignal.aborted !== true) throw error;
          cancelled = true;
          const applied = appliedSession<HarnessSession>(ctx) ?? session;
          const message = normalizeMessage(effectiveInput?.message);
          await stopWith(
            "cancel",
            message === undefined || applied.history.length > session.history.length
              ? applied
              : changeHistory(applied, {
                  append: [createUserMessage("user", userContentOf(message))],
                }),
          );
        }
        const announced = announceWaiting(beforeView, currentProjection(ctx).view);
        if (announced.length > 0) {
          await publish(announced);
          slice = { ...slice, session: saveSessionProjection(slice.session, ctx) };
        }
        const endRequest =
          currentProjection(ctx).view.session.status === "ended"
            ? undefined
            : lifecycleScope?.requestedEnd?.();
        if (endRequest !== undefined) {
          await endNow(slice.session, { hook: endRequest.hook }, slice.stepsRun);
        }
      };
      let idleWakeAt: number | undefined;
      try {
        await runBody();
        authStep?.cleanup?.();
        if (
          lifecycleScope !== undefined &&
          !wasEnded &&
          currentProjection(ctx).view.session.status === "ended"
        ) {
          await lifecycleScope.onEnd?.("completed");
        }
        if (lifecycleScope !== undefined) {
          slice = { ...slice, session: await lifecycleScope.commit(slice.session) };
          idleWakeAt = lifecycleScope.idleWakeAt?.();
        }
      } catch (error) {
        await lifecycleScope?.rollback(error);
        throw error;
      } finally {
        await lifecycleScope?.dispose();
      }
      if (idleWakeAt !== undefined) {
        computedIdleWakeAt = idleWakeAt;
      }
    });

    return {
      ...snapshot(slice.session),
      ...(cancelled && { cancelled: true }),
      ...(computedIdleWakeAt !== undefined && { idleWakeAt: computedIdleWakeAt }),
      outcome: slice.outcome,
      stepsRun: slice.stepsRun,
    };
  };
  return runWithIsolatedAsyncContext(() => withCoreHost(hostPorts, execute), {
    priority: input.priority,
    signal: input.abortSignal,
  });
}

async function reactTo(
  ctx: ContextContainer,
  stack: HarnessStack,
  facts: readonly SessionEvent[],
  history: HarnessSession["history"],
  isolate: boolean,
  priority?: "foreground" | "background",
): Promise<void> {
  if (facts.length === 0 || !hasStage(stack, "on")) return;
  try {
    const run = () =>
      contextStorage.run(ctx, () => runHarnessObservers(ctx, stack, facts, history));
    await (isolate ? runWithIsolatedAsyncContext(run, { priority }) : run());
  } catch (error) {
    log.warn("the harness event handlers could not run", { error });
  }
}

const CORE_SKIP_CONTEXT_KEYS: ReadonlySet<string> = new Set([
  SESSION_AGENT_CONTEXT_KEY_NAME,
  BUNDLE_CONTEXT_KEY_NAME,
  UploadPolicyKey.name,
]);

function serializeCoreContext(ctx: ContextContainer): Record<string, unknown> {
  const serialized = serializeCoreEntries(ctx, CORE_SKIP_CONTEXT_KEYS);
  delete serialized[STATE_LAYOUT_KEY];
  return serialized;
}

async function hydrateCoreContext(
  serializedContext: Record<string, unknown> | undefined,
  seedContext?: (ctx: ContextContainer) => void,
): Promise<ContextContainer> {
  const initial = new ContextContainer();
  seedContext?.(initial);
  if (serializedContext === undefined) return initial;
  assertCompatibleStateLayout(serializedContext, { allowUnstampedMounts: true });
  return await deserializeValidatedCoreEntries(serializedContext, initial, CORE_SKIP_CONTEXT_KEYS);
}
