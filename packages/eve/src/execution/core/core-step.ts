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
  AnswerRespondersKey,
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
import { rootSessionIdOf } from "#execution/core/sessions-port.js";
import type { SessionAuthContext } from "#shared/session-types.js";
import type { UploadPolicy } from "#shared/upload-policy.js";

export { AnswerRespondersKey };

export const RelayedAuthorizationCallbacksKey = new ContextKey<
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
  const liveIds = new Set(
    Object.values(view.responses)
      .filter((r) => view.interactions[r.interactionId]?.status === "open")
      .map((r) => r.responseId),
  );
  for (const a of answers) {
    map.set(a.responseId, a.responder !== undefined ? a.responder : defaultResponder);
    if (view.interactions[a.interactionId]?.status === "open") liveIds.add(a.responseId);
  }
  const kept: [string, SessionAuthContext | null][] = [];
  const closed: [string, SessionAuthContext | null][] = [];
  for (const entry of map) (liveIds.has(entry[0]) ? kept : closed).push(entry);
  ctx.set(AnswerRespondersKey, Object.fromEntries([...kept, ...closed.slice(-32)]));
}
import {
  assertCompatibleStateLayout,
  deserializeValidatedCoreEntries,
  serializeCoreEntries,
  STATE_LAYOUT_KEY,
} from "#context/serialize.js";
import { hasStage, runHarnessObservers, type HarnessStack } from "#definitions/harness/stack.js";
import { compactHistory } from "#execution/compaction/control.js";
import {
  withAttachedStackContinuations,
  type ContinuationDriver,
} from "#execution/core/continuation-driver.js";
import {
  CoreHostKey,
  resolveCoreHost,
  withCoreHost,
  type HostPorts,
  type StepLifecycleScope,
} from "#context/core-host.js";
import {
  HitlHandlersRequiredError,
  resolveHitlHandlers,
  type HitlExecutionHandlers,
} from "#execution/core/hitl-handlers.js";
import { clearSession, createKernel } from "#execution/core/kernel-host.js";
import { runSlice } from "#execution/core/model-call-batching.js";
import { waitOf } from "#execution/core/step-session.js";
import { withToolStartCheckpoint } from "#execution/tool-port/call-executor.js";
import { earliestWakeAt } from "#kernel/continuation.js";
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
import { admitDeliveries, endSession, settleControl } from "#harness/session-machine/deliveries.js";
import { changeHistory } from "#harness/session-machine/history.js";
import {
  cancel,
  controlDeliveryFor,
  fail,
  interruptStartedCalls,
  receive,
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
import type { Principal } from "#protocol/session-events/envelope.js";
import type { SessionEvent } from "#protocol/session-event.js";
import type { SessionUsageLimitSetting } from "#shared/agent-definition.js";
import type { SessionCapabilities } from "#shared/session-types.js";

const log = /*#__PURE__*/ createLogger("execution.core-step");

const EMPTY_HOST_PORTS: HostPorts = {};

const RESPONDER_STEER_DISALLOWED_FIELDS: ReadonlySet<string> = /*#__PURE__*/ new Set([
  "context",
  "deliveries",
  "frameworkMessageKind",
  "history",
  inputTextKey,
  "message",
  "metadata",
  "outputSchema",
  "preserveAuthAttributes",
  "turnPolicy",
  "uploadPolicy",
]);

export function stripResponderSteerInput(input: HarnessStepInput): HarnessStepInput {
  const stripped: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(omitClientContext(input))) {
    if (!RESPONDER_STEER_DISALLOWED_FIELDS.has(key)) stripped[key] = value;
  }
  if (input.deliveries !== undefined) {
    stripped.deliveries = input.deliveries.map(({ deliveryId }) => ({ deliveryId, parts: [] }));
  }
  return stripped as HarnessStepInput;
}

export type CoreStop = "cancel" | { readonly code: string; readonly message: string };

export type CoreControl =
  | "clear"
  | "compact"
  | {
      readonly deliveryId?: string;
      readonly hook?: string;
      readonly kind: "apply-cancel" | "clear" | "compact" | "end" | "ignore-cancel";
      readonly principal?: Principal;
      readonly reason?: string;
    };

export interface CoreSnapshot {
  readonly activeUploadPolicy?: UploadPolicy;
  readonly session: HarnessSession;
  readonly serializedContext: Record<string, unknown>;
  readonly react: (facts: readonly SessionEvent[]) => Promise<void>;
}

export interface CoreStepInput {
  readonly agentIdentity?: AgentIdentity;
  readonly harness: HarnessStack;
  readonly hitl?: HitlExecutionHandlers;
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
  readonly checkpointOnTurnStart?: boolean;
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
  const resolvedHostPorts = resolveCoreHost(hostPorts);
  const stepLifecycle = resolvedHostPorts.host.stepLifecycle;
  const execute = async (): Promise<CoreStepResult> => {
    const stack = input.harness;
    const ctx = await hydrateCoreContext(input.serializedContext, stepLifecycle?.seedContext);
    ctx.setVirtualContext(CoreHostKey, resolvedHostPorts);
    ctx.set(SessionIdKey, input.session.sessionId);
    if (ctx.get(ParentSessionKey) === undefined) {
      const marker = "::sub::";
      const split = input.session.sessionId.lastIndexOf(marker);
      if (split > 0) {
        const parentId = input.session.sessionId.slice(0, split);
        ctx.set(ParentSessionKey, {
          callId: input.session.sessionId.slice(split + marker.length),
          rootSessionId: rootSessionIdOf(input.session.sessionId) ?? parentId,
          sessionId: parentId,
          turn: { id: "", sequence: 0 },
        });
      }
    }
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
    const {
      capabilities,
      checkpoint,
      continuations,
      control,
      defaultSettings,
      eagerToolExecution,
      externalUsage,
      maxSteps,
      now,
      priority,
      resolveModel,
      sessionUsageLimit,
      steeringSignal,
      stop,
    } = input;
    const isEnded = () => currentProjection(ctx).view.session.status === "ended";
    const snapshot = (session: HarnessSession): CoreSnapshot => ({
      activeUploadPolicy: isBetweenTurns(currentProjection(ctx))
        ? undefined
        : ctx.get(UploadPolicyKey),
      react: (facts) =>
        reactTo(ctx, stack, facts, session.history, !isActiveContext(ctx), hostPorts, priority),
      serializedContext: serializeCoreContext(ctx),
      session: dropClosedRecords(saveSessionProjection(session, ctx), currentProjection(ctx)),
    });
    const runCheckpoint =
      checkpoint === undefined
        ? undefined
        : async (session: HarnessSession) => {
            await lifecycleScope?.checkpoint?.(session);
            await checkpoint(snapshot(session));
          };

    const resolvedContinuations = withAttachedStackContinuations(continuations, stack, now);
    const hitl = resolveHitlHandlers({
      continuations: resolvedContinuations,
      harness: stack,
      hitl: input.hitl,
    });
    const kernelConfig: KernelConfig = {
      abortSignal: effectiveAbortSignal,
      capabilities,
      checkpoint: runCheckpoint,
      continuations: resolvedContinuations,
      ctx,
      defaultSettings,
      eagerToolExecution: eagerToolExecution === true,
      externalUsage,
      handleEvent: publish,
      harness: stack,
      ...(hitl !== undefined && { hitl }),
      hostPorts,
      now,
      resolveModel,
      sessionUsageLimit,
      steeringSignal,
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
      if (hitl === undefined) {
        if (rawAnswers?.length) {
          throw new HitlHandlersRequiredError("human interaction responses");
        }
        if (effectiveInput?.authorizationCallbacks?.length) {
          throw new HitlHandlersRequiredError("authorization callbacks");
        }
      }
      let hasMatchingAnswers = false;
      let hasConvertedStaleAnswers = false;
      let ignoredDroppedAnswerDelivery = false;
      if (rawAnswers?.length && effectiveInput !== undefined) {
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
            return between
              ? (explicitResponder !== undefined &&
                  principalOf(responder) === principalOf(explicitResponder)) ||
                  (explicitResponder === undefined && (prevAuth === undefined || prevAuth === null))
              : responder !== null && principalOf(responder) === principalOf(prevAuth);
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
              !rest.context?.length &&
              !rest.runtimeActionResults?.length &&
              !rest.history?.length;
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
      const initAuth =
        effectiveInput?.initiator !== undefined ? effectiveInput.initiator : pre.setInitiator;
      if (!hadInit && initAuth !== undefined) ctx.set(InitiatorAuthKey, initAuth);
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
      const activeTurn = activeTurnId(position);
      const turnMetadata =
        proj.view.turns[activeTurn]?.metadata ?? (between ? effectiveInput?.metadata : undefined);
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
        turn: {
          id: activeTurn,
          sequence: position.sequence,
          ...(turnMetadata !== undefined && { metadata: turnMetadata }),
        },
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
      const authStep = hostPorts.auth?.authorization?.consumeCallbacks?.({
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
      if (incomingAuthCallbacks?.length) {
        const matchedAttemptIds = new Set(signInCompletions?.challenges.map((c) => c.attemptId));
        const unmatched = incomingAuthCallbacks.filter(
          (cb) => !matchedAttemptIds.has(cb.attemptId),
        );
        if (unmatched.length > 0) {
          const existing = ctx.get(RelayedAuthorizationCallbacksKey) ?? [];
          const seen = new Set(existing.map((cb) => cb.attemptId));
          ctx.set(RelayedAuthorizationCallbacksKey, [
            ...existing,
            ...unmatched.filter((cb) => !seen.has(cb.attemptId)),
          ]);
        }
      }
      const activeKernelConfig: KernelConfig = {
        ...kernelConfig,
        ...(input.agentIdentity !== undefined && {
          runtimeIdentity: {
            agentId: input.agentIdentity.id,
            agentName: input.agentIdentity.name,
            eveVersion: "",
          },
        }),
        ...(lifecycleScope?.instrumentation !== undefined && {
          instrumentation: lifecycleScope.instrumentation,
        }),
        ...(input.checkpointOnTurnStart === true &&
          runCheckpoint !== undefined && {
            onTurnStart: (current: HarnessSession) => runCheckpoint(current),
          }),
        ...(signInCompletions !== undefined && { signInCompletions }),
        ...(effectiveInput?.typedAnswers !== undefined && {
          typedAnswers: effectiveInput.typedAnswers,
        }),
      };
      const activeStep = createKernel(activeKernelConfig);

      const runBody = async (): Promise<void> => {
        const cancelContinuations = async (from: HarnessSession): Promise<HarnessSession> => {
          const pending = sessionView(currentProjection(ctx), from.state).turn.continuations ?? [];
          if (pending.length === 0) return from;
          return (
            await createKernel({
              ...activeKernelConfig,
              control: async (runtime, store) => {
                for (const { callId, kind } of [...pending].reverse()) {
                  await runtime.config.continuations
                    ?.find((d) => d.kind === kind)
                    ?.cancel(runtime, store, callId);
                }
                return { outcome: { kind: "idle" }, session: store.session() };
              },
            })(from)
          ).session;
        };
        const recovery =
          stop === undefined && (control === undefined || control === "compact")
            ? await settleInterruptedCalls(ctx, session, publish, continuations)
            : { exhausted: false, session };
        session = recovery.session;
        const setSlice = (outcome: StepOutcome, next: HarnessSession, stepsRun = 0) => {
          slice = { outcome, session: saveSessionProjection(next, ctx), stepsRun };
        };
        const applyInstrumented = (
          from: HarnessSession,
          transition: Parameters<typeof applyTransition>[1],
        ) => {
          const inst = lifecycleScope?.instrumentation;
          return !inst
            ? applyTransition(from, transition, publish)
            : inst.runStep(
                { environment: "unknown", eveVersion: "", hasInput: false, session: from },
                (s) =>
                  applyTransition(
                    from,
                    transition,
                    s.createHandleEvent({ handleEvent: publish, isFrameworkTool: () => false }) ??
                      publish,
                  ),
              );
        };
        const ensureStarted = (from: HarnessSession) =>
          turnPosition(currentProjection(ctx)).sessionStarted
            ? Promise.resolve(from)
            : applyTransition(
                from,
                unchangedBy(
                  admitDeliveries([], { start: {} }),
                  sessionView(currentProjection(ctx), from.state).turn,
                ),
                publish,
              );
        const endNow = async (
          from: HarnessSession,
          cause: { readonly hook: string } | { readonly policy: string } | undefined,
          stepsRun: number,
          controlDelivery?: { readonly deliveryId: string; readonly principal?: Principal },
        ) => {
          const current = await cancelContinuations(from);
          const projection = currentProjection(ctx);
          const view = sessionView(projection, current.state);
          const endSpec = controlDelivery
            ? { control: controlDelivery, outcome: "completed" as const }
            : cause
              ? { cause, outcome: "completed" as const }
              : { control: controlDeliveryFor(view), outcome: "completed" as const };
          const ended = isEnded()
            ? current
            : await applyInstrumented(
                current,
                unchangedBy(endSession(projection, endSpec), {
                  batches: [],
                  remembered: view.turn.remembered,
                }),
              );
          setSlice({ kind: "ended", output: undefined }, ended, stepsRun);
        };
        if (control !== undefined) {
          if (isEnded()) return setSlice({ kind: "ended", output: undefined }, session);
          const cObj = typeof control === "object" ? control : undefined;
          const controlDelivery = cObj?.deliveryId
            ? { deliveryId: cObj.deliveryId, ...(cObj.principal && { principal: cObj.principal }) }
            : undefined;
          if (cObj?.kind === "end") {
            const cause = cObj.hook
              ? { hook: cObj.hook }
              : cObj.reason
                ? { policy: cObj.reason }
                : undefined;
            return await endNow(await ensureStarted(session), cause, 0, controlDelivery);
          }
          if (
            (cObj?.kind === "ignore-cancel" || cObj?.kind === "apply-cancel") &&
            controlDelivery
          ) {
            return setSlice(
              { kind: "idle" },
              await applyInstrumented(
                session,
                unchangedBy(
                  settleControl({
                    control: controlDelivery,
                    outcome: cObj.kind === "apply-cancel" ? "applied" : "ignored",
                    source: "cancel",
                  }),
                  sessionView(currentProjection(ctx), session.state).turn,
                ),
              ),
            );
          }
          const controlKind = cObj?.kind ?? (control as "clear" | "compact");
          const current = await ensureStarted(
            controlKind === "clear" ? await cancelContinuations(session) : session,
          );
          const controlled = await createKernel({
            ...activeKernelConfig,
            ...(controlDelivery !== undefined && { controlDelivery }),
            control:
              controlKind === "clear"
                ? clearSession
                : async (runtime, store) => {
                    const compacted = await compactHistory(runtime, store);
                    if (compacted.outcome.kind !== "idle") return compacted;
                    const wait = waitOf(runtime, store);
                    return wait.kind === "idle"
                      ? compacted
                      : {
                          outcome:
                            wait.kind === "runnable"
                              ? { kind: "continue" }
                              : { kind: "waiting", wakeAt: wait.wakeAt },
                          session: compacted.session,
                        };
                  },
          })(current);
          setSlice(controlled.outcome, controlled.session);
          return;
        }
        const stopWith = async (stop: CoreStop, from: HarnessSession) => {
          const current = stop === "cancel" ? await cancelContinuations(from) : from;
          const view = sessionView(currentProjection(ctx), current.state);
          const stopped = await applyInstrumented(
            current,
            stop === "cancel" ? cancel(view) : fail(view, stop),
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
              session = await applyInstrumented(
                session,
                unchangedBy(
                  admitDeliveries(
                    fresh.map((d) => ({
                      deliveryId: d.deliveryId,
                      ...(d.principal !== undefined && { principal: d.principal }),
                      ...((d as { readonly reply?: boolean }).reply === true && { reply: true }),
                      ...(d.source !== undefined && { source: d.source }),
                      ...(ignoredDroppedAnswerDelivery && {
                        ignored: { reason: "unknown-or-unauthorized-response" },
                      }),
                    })),
                    turnPosition(projection).sessionStarted ? {} : { start: {} },
                  ),
                  sessionView(projection, session.state).turn,
                ),
              );
            } catch (error) {
              if (!isTurnCancellation(error)) throw error;
              cancelled = true;
              if (
                isBetweenTurns(currentProjection(ctx)) &&
                (effectiveInput.message !== undefined || (effectiveInput.context?.length ?? 0) > 0)
              ) {
                const view = sessionView(currentProjection(ctx), session.state);
                session = await applyTransition(
                  session,
                  receive(view, { deliveries: effectiveInput.deliveries }),
                  publish,
                ).catch((receiveErr) => {
                  if (!isTurnCancellation(receiveErr)) throw receiveErr;
                  return appliedSession(ctx) ?? session;
                });
              }
              await stopWith("cancel", session);
              return;
            }
          }
          if (ignoredDroppedAnswerDelivery) {
            effectiveInput = undefined;
          }
        }
        if (stop === "cancel") {
          cancelled = true;
          if (
            isBetweenTurns(currentProjection(ctx)) &&
            effectiveInput !== undefined &&
            (effectiveInput.message !== undefined || effectiveInput.context !== undefined)
          ) {
            session = await applyTransition(
              session,
              receive(sessionView(currentProjection(ctx), session.state), {
                ...(effectiveInput.deliveries !== undefined &&
                  effectiveInput.deliveries.length > 0 && {
                    deliveries: effectiveInput.deliveries.map((d) => ({
                      deliveryId: d.deliveryId,
                      parts: [],
                    })),
                  }),
              }),
              publish,
            );
          }
        }
        if (stop !== undefined) return await stopWith(stop, session);
        if (recovery.exhausted) return await stopWith(TURN_INTERRUPTED, session);
        recordAppliedSession(ctx, session);
        const sliceOf = () =>
          runSlice({
            initialInput: effectiveInput,
            initialSession:
              effectiveInput?.outputSchema !== undefined
                ? { ...session, outputSchema: effectiveInput.outputSchema }
                : session,
            maxSteps: maxSteps ?? DEFAULT_MAX_CORE_STEPS,
            runStep: ({ session: current, stepInput }) => activeStep(current, stepInput),
            steeringSignal,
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
        const endRequest = isEnded() ? undefined : lifecycleScope?.requestedEnd?.();
        if (endRequest !== undefined) {
          await endNow(slice.session, { hook: endRequest.hook }, slice.stepsRun);
        }
      };
      try {
        await runBody();
        authStep?.cleanup?.();
        if (lifecycleScope !== undefined && !wasEnded && isEnded()) {
          await lifecycleScope.onEnd?.("completed");
        }
        if (lifecycleScope !== undefined) {
          if (lifecycleScope.commit !== undefined) {
            slice = { ...slice, session: await lifecycleScope.commit(slice.session) };
          }
          computedIdleWakeAt = lifecycleScope.idleWakeAt?.();
        }
        const detachedWakeAt = earliestWakeAt(
          sessionView(currentProjection(ctx), slice.session.state).turn.detached ?? [],
        );
        if (detachedWakeAt !== undefined) {
          computedIdleWakeAt =
            computedIdleWakeAt === undefined
              ? detachedWakeAt
              : Math.min(computedIdleWakeAt, detachedWakeAt);
        }
      } catch (error) {
        await lifecycleScope?.rollback?.(error);
        throw error;
      } finally {
        await lifecycleScope?.dispose?.();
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
  hostPorts: HostPorts,
  priority?: "foreground" | "background",
): Promise<void> {
  if (facts.length === 0 || !hasStage(stack, "on")) return;
  try {
    const run = () =>
      withCoreHost(hostPorts, () =>
        contextStorage.run(ctx, () => runHarnessObservers(ctx, stack, facts, history)),
      );
    await (isolate ? runWithIsolatedAsyncContext(run, { priority }) : run());
  } catch (error) {
    log.warn("the harness event handlers could not run", { error });
  }
}

const CORE_SKIP_CONTEXT_KEYS: ReadonlySet<string> = /*#__PURE__*/ new Set([
  SESSION_AGENT_CONTEXT_KEY_NAME,
  BUNDLE_CONTEXT_KEY_NAME,
  "eve.channel",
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
