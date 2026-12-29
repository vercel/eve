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
import { evaluateSessionCodeUpgrade } from "#execution/core/code-upgrade.js";
import { type ContinuationDriver } from "#execution/core/continuation-driver.js";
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
import {
  admitDeliveries,
  consumeDelivery,
  endSession,
  settleControl,
  settleDelivery,
} from "#harness/session-machine/deliveries.js";
import { changeHistory } from "#harness/session-machine/history.js";
import {
  cancel,
  controlDeliveryFor,
  fail,
  finishRun,
  interruptStartedCalls,
  receive,
  settleMirroredInteractions,
} from "#harness/session-machine/transitions.js";
import {
  activeTurnId,
  detachedTreeContinuations,
  isBetweenTurns,
  turnPosition,
} from "#harness/session-machine/view.js";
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
import {
  recordCodeUpgradeCompleted,
  recordCodeUpgradeRetained,
  writeCodeUpgradeState,
} from "#kernel/upgrade.js";
import { activeTurnIdOf } from "#protocol/session-projection.js";
import { copyView } from "#protocol/session-projection/fold.js";
import { openRequests } from "#protocol/session-projection/reader.js";
import type {
  AuthorizationCallbackInput,
  ControlDelivery,
  HarnessSession,
  HarnessStepInput,
  KernelConfig,
  SessionPublication,
  StepOutcome,
} from "#harness/types.js";
import { createLogger } from "#context/logging.js";
import type { UserPart } from "#protocol/session-events/envelope.js";
import type { DeliverySource } from "#protocol/session-events/families/delivery.js";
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
    stripped.deliveries = input.deliveries.map(({ deliveryId, principal, source }) => ({
      deliveryId,
      parts: [],
      ...(principal !== undefined && { principal }),
      ...(source !== undefined && { source }),
    }));
  }
  return stripped as HarnessStepInput;
}

export type CoreStop = "cancel" | { readonly code: string; readonly message: string };

export interface SettleRelayedDelivery extends ControlDelivery {
  readonly parts?: readonly UserPart[];
  readonly source?: DeliverySource;
}

export interface SettleRelayedOptions {
  readonly answered?: readonly { readonly interactionId: string }[];
  readonly delivery?: SettleRelayedDelivery;
  readonly ignoredOnCancel?: readonly (ControlDelivery & { readonly source?: DeliverySource })[];
  readonly preserveAuthAttributes?: readonly string[];
  readonly supersedeTasks?: readonly string[];
  readonly turnAuth?: SessionAuthContext | null;
  readonly withdrawn?: readonly string[];
}

export type CoreControl =
  | "clear"
  | "compact"
  | { readonly kind: "clear"; readonly delivery?: ControlDelivery }
  | { readonly kind: "compact"; readonly delivery?: ControlDelivery }
  | { readonly kind: "end"; readonly delivery?: ControlDelivery; readonly reason?: string }
  | {
      readonly kind: "settle-control";
      readonly delivery: ControlDelivery;
      readonly outcome: "applied" | "ignored" | "failed";
      readonly reason?: string;
      readonly source: string;
    }
  | ({
      readonly kind: "settle-relayed";
    } & SettleRelayedOptions);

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
  readonly control?: CoreControl;
  readonly stop?: CoreStop;
  readonly uploadPolicy?: UploadPolicy;
  readonly now?: () => number;
  readonly observedRevision?: string;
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
      if (currentProjection(ctx).view.session.status !== "new") {
        await flushPendingData(messages);
      }
      const materialized = foldPublication(ctx, publication);
      await input.onEvent?.(materialized, messages);
      if (currentProjection(ctx).view.session.status !== "new") {
        await flushPendingData(messages);
      }
      if (stepLifecycle?.onPublish !== undefined) {
        const events = Array.isArray(materialized) ? materialized : [materialized];
        const ends = events.some(
          (event) => event.type === "turn.settled" || event.type === "session.ended",
        );
        const canCancelControl =
          typeof input.control === "object" && input.control.kind === "settle-relayed";
        const canCancel = !ends && (input.control === undefined || canCancelControl) && !cancelled;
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
        if (currentProjection(ctx).view.session.status !== "new") {
          await flushPendingData(messages);
        }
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
    let checkpointsClosed = false;
    let pendingCheckpoint:
      | {
          latest: HarnessSession;
          readonly promise: Promise<void>;
          readonly resolve: () => void;
        }
      | undefined;
    let inflightCheckpoint: Promise<void> = Promise.resolve();
    const runCheckpoint =
      checkpoint === undefined
        ? undefined
        : (current: HarnessSession): Promise<void> => {
            if (checkpointsClosed) return Promise.resolve();
            if (pendingCheckpoint !== undefined) {
              pendingCheckpoint.latest = current;
              return pendingCheckpoint.promise;
            }
            const deferred = Promise.withResolvers<void>();
            const batch = {
              latest: current,
              promise: deferred.promise,
              resolve: deferred.resolve,
            };
            pendingCheckpoint = batch;
            queueMicrotask(() => {
              if (pendingCheckpoint === batch) pendingCheckpoint = undefined;
              if (checkpointsClosed) {
                deferred.resolve();
                return;
              }
              const target = batch.latest;
              const run = inflightCheckpoint.then(async () => {
                if (checkpointsClosed) return;
                await lifecycleScope?.checkpoint?.(target);
                await checkpoint(snapshot(target));
              });
              inflightCheckpoint = run.catch(() => undefined);
              run.then(deferred.resolve, deferred.reject);
            });
            return deferred.promise;
          };
    const closeCheckpoints = async (): Promise<void> => {
      checkpointsClosed = true;
      const dropped = pendingCheckpoint;
      pendingCheckpoint = undefined;
      dropped?.resolve();
      await inflightCheckpoint;
    };

    const hitl = resolveHitlHandlers({
      continuations,
      harness: stack,
      hitl: input.hitl,
    });
    const kernelConfig: KernelConfig = {
      abortSignal: effectiveAbortSignal,
      capabilities: capabilities ?? ctx.get(CapabilitiesKey),
      checkpoint: runCheckpoint,
      continuations,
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
      const openQuestionIds = new Set(
        open.filter((r) => r.request.kind === "question").map((r) => r.interactionId),
      );
      const hasQuestionAnswers =
        hasMatchingAnswers &&
        !hasMsg &&
        (effectiveInput?.answers ?? []).some((a) => openQuestionIds.has(a.interactionId));
      const post = resolvePostDeliverPrincipal({
        ...base,
        currentAuth: preAuth,
        deferCallerSteeredClear: pre.deferCallerSteeredClear,
        hadInitiator: hadInit,
        hasAnswers: hasMatchingAnswers && !hasMsg,
        hasQuestionAnswers,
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
        ...(signInCompletions !== undefined && { signInCompletions }),
        ...(lifecycleScope?.instrumentation !== undefined && {
          instrumentation: lifecycleScope.instrumentation,
        }),
      };
      const activeStep = createKernel(activeKernelConfig);
      const outerPublish =
        lifecycleScope?.wrapHandleEvent !== undefined
          ? lifecycleScope.wrapHandleEvent(publish)
          : publish;

      const runBody = async (): Promise<void> => {
        const cancelContinuations = async (from: HarnessSession): Promise<HarnessSession> => {
          const pending = sessionView(currentProjection(ctx), from.state).turn.continuations ?? [];
          if (pending.length === 0) return from;
          return (
            await createKernel({
              ...activeKernelConfig,
              control: async (runtime, store) => {
                for (const entry of [...pending].reverse()) {
                  const driver = runtime.config.continuations?.find((d) => d.kind === entry.kind);
                  if (entry.detached === true && driver?.terminate !== undefined) {
                    await driver.terminate(runtime, store, entry.callId, {
                      reason: "turn-cancelled",
                    });
                  } else {
                    await driver?.cancel(runtime, store, entry.callId);
                  }
                }
                return { outcome: { kind: "idle" }, session: store.session() };
              },
            })(from)
          ).session;
        };
        const controlKind =
          control === undefined ? undefined : typeof control === "string" ? control : control.kind;
        const controlDelivery =
          control === undefined || typeof control === "string" ? undefined : control.delivery;
        const recovery =
          stop === undefined && (controlKind === undefined || controlKind === "compact")
            ? await settleInterruptedCalls(ctx, session, outerPublish, continuations)
            : { exhausted: false, session };
        session = recovery.session;
        const setSlice = (outcome: StepOutcome, next: HarnessSession, stepsRun = 0) => {
          slice = { outcome, session: saveSessionProjection(next, ctx), stepsRun };
        };
        const endNow = async (
          from: HarnessSession,
          cause: { readonly hook: string } | { readonly policy: string } | undefined,
          stepsRun: number,
          delivery?: ControlDelivery,
        ) => {
          const current = await cancelContinuations(from);
          const projection = currentProjection(ctx);
          const view = sessionView(projection, current.state);
          const ended = isEnded()
            ? current
            : await applyTransition(
                current,
                unchangedBy(
                  endSession(
                    projection,
                    cause !== undefined
                      ? { cause, outcome: "completed" }
                      : { control: controlDeliveryFor(view, delivery), outcome: "completed" },
                  ),
                  { batches: [], remembered: view.turn.remembered },
                ),
                outerPublish,
              );
          setSlice({ kind: "ended", output: undefined }, ended, stepsRun);
        };
        const stopWith = async (stop: CoreStop, from: HarnessSession) => {
          const current = stop === "cancel" ? await cancelContinuations(from) : from;
          const view = sessionView(currentProjection(ctx), current.state);
          const stopped = await applyTransition(
            current,
            stop === "cancel" ? cancel(view) : fail(view, stop),
            outerPublish,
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
        if (control !== undefined) {
          if (isEnded()) {
            setSlice({ kind: "ended", output: undefined }, session);
            return;
          }
          if (
            controlKind === "settle-control" &&
            typeof control === "object" &&
            "outcome" in control
          ) {
            const next = await applyTransition(
              session,
              unchangedBy(
                settleControl({
                  control: control.delivery,
                  outcome: control.outcome,
                  ...(control.reason !== undefined && { reason: control.reason }),
                  source: control.source,
                }),
                sessionView(currentProjection(ctx), session.state).turn,
              ),
              outerPublish,
            );
            setSlice({ kind: "idle" }, next);
            return;
          }
          if (
            controlKind === "settle-relayed" &&
            typeof control === "object" &&
            control.kind === "settle-relayed"
          ) {
            let next = session;
            if (control.turnAuth !== undefined) {
              const nextAuth =
                resolvePreDeliverPrincipal({
                  deliveryAuth: control.turnAuth,
                  deliverySteeredBy: undefined,
                  hasDelivery: true,
                  hasMessagePayload: true,
                  hasOpenApproval: false,
                  preserveAuthAttributes: control.preserveAuthAttributes,
                  previousAuth: ctx.get(AuthKey),
                  previousSteeredBy: ctx.get(SteeredByKey),
                  principalPolicy: "match",
                  sessionStarted: true,
                  startedBetweenTurns: false,
                }).turnAuth ?? control.turnAuth;
              ctx.set(AuthKey, nextAuth);
              const existingSession = ctx.get(SessionKey);
              if (existingSession !== undefined) {
                ctx.setVirtualContext(SessionKey, {
                  ...existingSession,
                  auth: {
                    ...existingSession.auth,
                    current: nextAuth,
                  },
                });
              }
            }
            const activeTurn = activeTurnIdOf(currentProjection(ctx));
            const superseding =
              control.supersedeTasks !== undefined && control.supersedeTasks.length > 0;
            if (control.delivery !== undefined) {
              const existingDelivery =
                currentProjection(ctx).view.deliveries[control.delivery.deliveryId];
              const alreadyRecorded = existingDelivery !== undefined;
              const alreadyConsumed =
                existingDelivery?.status === "consumed" || existingDelivery?.status === "settled";
              try {
                if (!alreadyRecorded) {
                  next = await applyTransition(
                    next,
                    unchangedBy(
                      admitDeliveries([
                        {
                          deliveryId: control.delivery.deliveryId,
                          ...(control.delivery.principal !== undefined && {
                            principal: control.delivery.principal,
                          }),
                          ...(control.delivery.source !== undefined && {
                            source: control.delivery.source,
                          }),
                        },
                      ]),
                      sessionView(currentProjection(ctx), next.state).turn,
                    ),
                    outerPublish,
                  );
                }
                if (activeTurn !== undefined && !superseding && !alreadyConsumed) {
                  next = await applyTransition(
                    next,
                    unchangedBy(
                      consumeDelivery(
                        control.delivery.deliveryId,
                        activeTurn,
                        control.delivery.parts,
                      ),
                      sessionView(currentProjection(ctx), next.state).turn,
                    ),
                    outerPublish,
                  );
                }
              } catch (error) {
                if (!isTurnCancellation(error) && hookCancellation.signal.aborted !== true) {
                  throw error;
                }
                cancelled = true;
                if (control.ignoredOnCancel !== undefined && control.ignoredOnCancel.length > 0) {
                  const currentView = currentProjection(ctx).view;
                  const pendingIgnored = control.ignoredOnCancel.filter(
                    (entry) => currentView.deliveries[entry.deliveryId]?.status !== "settled",
                  );
                  if (pendingIgnored.length > 0) {
                    next = await applyTransition(
                      next,
                      unchangedBy(
                        admitDeliveries(
                          pendingIgnored.map((entry) => ({
                            deliveryId: entry.deliveryId,
                            ignored: {},
                            ...(entry.principal !== undefined && { principal: entry.principal }),
                            recorded: currentView.deliveries[entry.deliveryId] !== undefined,
                            ...(entry.source !== undefined && { source: entry.source }),
                          })),
                        ),
                        sessionView(currentProjection(ctx), next.state).turn,
                      ),
                      outerPublish,
                    );
                  }
                }
                await stopWith("cancel", next);
                return;
              }
            }
            if (control.answered !== undefined && control.answered.length > 0) {
              const view = sessionView(currentProjection(ctx), next.state);
              const openAnswered = control.answered.filter(
                (entry) =>
                  view.projection.view.interactions[entry.interactionId]?.status === "open",
              );
              if (openAnswered.length > 0) {
                next = await applyTransition(
                  next,
                  settleMirroredInteractions(
                    view,
                    openAnswered.map((entry) => ({
                      interactionId: entry.interactionId,
                      outcome: "accepted" as const,
                    })),
                  ),
                  outerPublish,
                );
              }
            }
            if (control.withdrawn !== undefined && control.withdrawn.length > 0) {
              const view = sessionView(currentProjection(ctx), next.state);
              next = await applyTransition(
                next,
                finishRun(view, { requestIds: control.withdrawn }),
                outerPublish,
              );
            }
            if (superseding) {
              const taskSet = new Set(control.supersedeTasks);
              const controlled = await createKernel({
                ...activeKernelConfig,
                control: async (runtime, store) => {
                  const targets = (store.view().turn.detached ?? []).filter(
                    (entry) => entry.task !== undefined && taskSet.has(entry.task.taskId),
                  );
                  for (const entry of targets) {
                    const driver = runtime.config.continuations?.find((d) => d.kind === entry.kind);
                    if (driver?.terminate !== undefined) {
                      await driver.terminate(runtime, store, entry.callId, {
                        reason: "superseded-by-message",
                      });
                    } else {
                      await driver?.cancel(runtime, store, entry.callId);
                    }
                  }
                  const wait = waitOf(runtime, store);
                  return wait.kind === "idle"
                    ? { outcome: { kind: "idle" }, session: store.session() }
                    : {
                        outcome:
                          wait.kind === "runnable"
                            ? { kind: "continue" }
                            : { kind: "waiting", wakeAt: wait.wakeAt },
                        session: store.session(),
                      };
                },
              })(next);
              setSlice(controlled.outcome, controlled.session);
              return;
            }
            if (
              control.delivery !== undefined &&
              activeTurn === undefined &&
              currentProjection(ctx).view.deliveries[control.delivery.deliveryId]?.status !==
                "settled"
            ) {
              next = await applyTransition(
                next,
                unchangedBy(
                  settleDelivery(control.delivery.deliveryId, "applied"),
                  sessionView(currentProjection(ctx), next.state).turn,
                ),
                outerPublish,
              );
            }
            setSlice({ kind: "idle" }, next);
            return;
          }
          if (controlKind === "end") {
            const reason =
              typeof control === "object" && "reason" in control ? control.reason : undefined;
            await endNow(
              session,
              controlDelivery !== undefined
                ? undefined
                : reason !== undefined && reason.startsWith("hook:")
                  ? { hook: reason.slice("hook:".length) }
                  : reason !== undefined && reason.length > 0
                    ? { policy: reason }
                    : undefined,
              0,
              controlDelivery,
            );
            return;
          }
          let current = controlKind === "clear" ? await cancelContinuations(session) : session;
          if (!turnPosition(currentProjection(ctx)).sessionStarted) {
            current = await applyTransition(
              current,
              unchangedBy(
                admitDeliveries([], { start: {} }),
                sessionView(currentProjection(ctx), current.state).turn,
              ),
              outerPublish,
            );
          }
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
                      ...(d.principal !== undefined && { principal: d.principal }),
                      ...(d.reply === true && { reply: true as const }),
                      ...(d.source !== undefined && { source: d.source }),
                      ...(ignoredDroppedAnswerDelivery && {
                        ignored: { reason: "unknown-or-unauthorized-response" },
                      }),
                    })),
                    turnPosition(projection).sessionStarted ? {} : { start: {} },
                  ),
                  sessionView(projection, session.state).turn,
                ),
                outerPublish,
              );
            } catch (error) {
              if (!isTurnCancellation(error)) throw error;
              cancelled = true;
              if (
                isBetweenTurns(currentProjection(ctx)) &&
                effectiveInput !== undefined &&
                (effectiveInput.message !== undefined || effectiveInput.context !== undefined)
              ) {
                const message = normalizeMessage(effectiveInput.message);
                if (message !== undefined) {
                  session = changeHistory(session, {
                    append: [createUserMessage("user", userContentOf(message))],
                  });
                }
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
                  outerPublish,
                );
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
        if (currentProjection(ctx).view.session.status !== "new") {
          await flushPendingData(currentHistory);
        }
      };
      try {
        try {
          await runBody();
        } finally {
          await closeCheckpoints();
        }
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
        const codeUpgradePort = resolvedHostPorts.host.codeUpgrade;
        if (codeUpgradePort !== undefined && !isEnded()) {
          const stepNow = now?.() ?? Date.now();
          const evaluated = await evaluateSessionCodeUpgrade({
            ctx,
            isIdleWake: slice.stepsRun === 0 && input.input === undefined,
            now: stepNow,
            observedRevision: input.observedRevision,
            port: codeUpgradePort,
            session: slice.session,
            stack: input.harness,
          });
          slice = { ...slice, session: evaluated.session };
          const upgradeState = evaluated.state;
          if (
            upgradeState?.upgradeAt !== undefined &&
            upgradeState.observedRevision !== undefined
          ) {
            if (upgradeState.upgradeAt <= stepNow) {
              const outcome = await codeUpgradePort
                .upgrade(upgradeState.observedRevision)
                .catch(() => "retained" as const);
              if (outcome === "upgraded") {
                const idleResumable = (
                  sessionView(currentProjection(ctx), slice.session.state).turn.detached ?? []
                ).filter((entry) => entry.task?.resumable === true && entry.task.status === "idle");
                if (idleResumable.length > 0) {
                  const retired = await createKernel({
                    ...activeKernelConfig,
                    control: async (runtime, store) => {
                      for (const entry of idleResumable) {
                        const driver = runtime.config.continuations?.find(
                          (d) => d.kind === entry.kind,
                        );
                        if (driver?.terminate !== undefined) {
                          await driver.terminate(runtime, store, entry.callId, {
                            reason: "code-upgrade",
                          });
                        }
                      }
                      return { outcome: { kind: "idle" }, session: store.session() };
                    },
                  })(slice.session);
                  slice = { ...slice, session: saveSessionProjection(retired.session, ctx) };
                }
              }
              const nextUpgradeState =
                outcome === "upgraded"
                  ? recordCodeUpgradeCompleted(stepNow)
                  : recordCodeUpgradeRetained(upgradeState);
              slice = {
                ...slice,
                session: {
                  ...slice.session,
                  state: writeCodeUpgradeState(slice.session.state, nextUpgradeState),
                },
              };
            } else {
              computedIdleWakeAt =
                computedIdleWakeAt === undefined
                  ? upgradeState.upgradeAt
                  : Math.min(computedIdleWakeAt, upgradeState.upgradeAt);
            }
          }
        }
        const detachedWakeAt = earliestWakeAt(
          detachedTreeContinuations(sessionView(currentProjection(ctx), slice.session.state).turn),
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
        const keepLive = slice?.outcome.kind === "continue" || slice?.outcome.kind === "waiting";
        await lifecycleScope?.dispose?.({ keepLive });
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
