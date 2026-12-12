import {
  ContextContainer,
  contextStorage,
  isActiveContext,
  runWithIsolatedAsyncContext,
} from "#context/container.js";
import { ContextKey } from "#context/key.js";
import { BUNDLE_CONTEXT_KEY_NAME, SESSION_AGENT_CONTEXT_KEY_NAME } from "#context/key-names.js";
import {
  AuthKey,
  CapabilitiesKey,
  InitiatorAuthKey,
  LiveCacheScopeKey,
  PendingDataPublicationsKey,
  SessionIdKey,
  SessionKey,
  SteeredByKey,
  UploadPolicyKey,
} from "#context/keys.js";
import type { SessionAuthContext } from "#shared/session-types.js";
import type { UploadPolicy } from "#shared/upload-policy.js";

export const AnswerRespondersKey = new ContextKey<
  Readonly<Record<string, SessionAuthContext | null>>
>("eve.answerResponders");
import { runInReadOnlyState } from "#context/read-only-state.js";
import { deserializeContext, serializeContext } from "#context/serialize.js";
import { harnessObserverContext } from "#definitions/harness/context.js";
import { hasStage } from "#definitions/harness/stack.js";
import { compactHistory } from "#execution/compaction/control.js";
import type { ContinuationDriver } from "#execution/core/continuation-driver.js";
import { withCoreHost, type HostPorts, type StepLifecycleScope } from "#context/core-host.js";
import { clearSession, createKernel } from "#execution/core/kernel-host.js";
import { runSlice } from "#execution/core/model-call-batching.js";
import { waitOf } from "#execution/core/step-session.js";
import { withToolStartCheckpoint } from "#execution/tool-port/call-executor.js";
import { activeStepAdmission } from "#kernel/admission.js";
import { readClientContext } from "#shared/client-context.js";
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
import { isBetweenTurns, turnPosition } from "#harness/session-machine/view.js";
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
  ControlDelivery,
  HarnessSession,
  HarnessStepInput,
  HarnessToolMap,
  KernelConfig,
  SessionPublication,
  StepOutcome,
} from "#harness/types.js";
import { hasDelegatedSessionContext } from "#execution/core/delegated-session-context.js";
import { createLogger } from "#context/logging.js";
import type { SessionEvent } from "#protocol/session-event.js";
import { SessionAgentKey } from "#runtime/sessions/session-agent-key.js";
import type { SessionAgent } from "#runtime/sessions/session-agent.js";
import type { SessionCapabilities } from "#shared/session-types.js";

const log = createLogger("execution.core-step");

const EMPTY_HOST_PORTS: HostPorts = {};

export type CoreStop = "cancel" | { readonly code: string; readonly message: string };

export type CoreControl =
  | "clear"
  | "compact"
  | { readonly kind: "clear"; readonly delivery?: ControlDelivery }
  | { readonly kind: "compact"; readonly delivery?: ControlDelivery }
  | { readonly kind: "end"; readonly reason?: string; readonly delivery?: ControlDelivery };

export function isCompactControl(control: CoreControl | undefined): boolean {
  return control === "compact" || (typeof control === "object" && control.kind === "compact");
}

export interface CoreSnapshot {
  readonly activeUploadPolicy?: UploadPolicy;
  readonly session: HarnessSession;
  readonly serializedContext: Record<string, unknown>;
  readonly react: (facts: readonly SessionEvent[]) => Promise<void>;
}

export interface CoreStepInput {
  readonly agent: SessionAgent;
  readonly resolveModel: KernelConfig["resolveModel"];
  readonly tools: HarnessToolMap;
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
  readonly runtimeIdentity?: KernelConfig["runtimeIdentity"];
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
    const ctx = await hydrateCoreContext(input.serializedContext, input.agent);
    ctx.set(SessionIdKey, input.session.sessionId);
    ctx.set(SessionAgentKey, input.agent);
    if (input.agent.id !== undefined) {
      ctx.setVirtualContext(LiveCacheScopeKey, input.agent.id);
    }
    if (input.capabilities !== undefined) {
      ctx.set(CapabilitiesKey, input.capabilities);
    }
    const effectiveCapabilities =
      input.capabilities ?? (ctx.has(CapabilitiesKey) ? ctx.get(CapabilitiesKey) : undefined);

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
        reactTo(ctx, input.agent, facts, session.history, !isActiveContext(ctx), input.priority),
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
      capabilities: effectiveCapabilities,
      checkpoint: runCheckpoint,
      continuations: input.continuations,
      ctx,
      eagerToolExecution: input.agent.settings.eagerToolExecution === true,
      externalUsage: input.externalUsage,
      handleEvent: publish,
      hostPorts,
      now: input.now,
      resolveModel: input.resolveModel,
      ...(input.runtimeIdentity !== undefined && { runtimeIdentity: input.runtimeIdentity }),
      sessionUsageLimit: input.agent.settings.limits?.sessionUsage,
      steeringSignal: input.steeringSignal,
      tools: input.tools,
      typedAnswers:
        input.serializedContext === undefined ||
        !hasDelegatedSessionContext(input.serializedContext),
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
          const { answers, auth, deliveries } = effectiveInput;
          effectiveInput = {
            answers,
            auth,
            deliveries: deliveries?.map(({ deliveryId }) => ({ deliveryId, parts: [] })),
          };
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
      const base = {
        deliveryAuth: effectiveInput?.auth,
        deliverySteeredBy: effectiveInput?.steeredBy,
        hasDelivery:
          effectiveInput !== undefined &&
          (hasMsg || hasMatchingAnswers || (effectiveInput.deliveries?.length ?? 0) > 0),
        principalPolicy: effectiveInput?.principalPolicy ?? ("match" as const),
        previousAuth: prevAuth,
        previousSteeredBy: prevSteered,
        sessionStarted: turnPosition(proj).sessionStarted,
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
      ctx.setVirtualContext(SessionKey, {
        auth: {
          current: auth,
          initiator: ctx.has(InitiatorAuthKey) ? (ctx.get(InitiatorAuthKey) ?? null) : auth,
          ...(currentSteeredBy !== undefined &&
            currentSteeredBy.length > 0 && { steeredBy: currentSteeredBy }),
        },
        sessionId: input.session.sessionId,
      } as never);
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
        const prevMap = ctx.get(AnswerRespondersKey) ?? {};
        const entries = Object.entries(prevMap);
        for (const a of effectiveInput.answers!) {
          entries.push([
            a.responseId,
            a.responder !== undefined ? a.responder : (explicitResponder ?? null),
          ]);
        }
        ctx.set(AnswerRespondersKey, Object.fromEntries(entries.slice(-32)));
      }

      const wasEnded = beforeView.session.status === "ended";
      if (stepLifecycle?.openStep !== undefined) {
        lifecycleScope = await stepLifecycle.openStep({
          abortSignal: effectiveAbortSignal,
          agent: input.agent,
          ctx,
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

      const activeKernelConfig: KernelConfig = lifecycleScope
        ? {
            ...kernelConfig,
            instrumentation: lifecycleScope.instrumentation,
            signInCompletions: lifecycleScope.signInCompletions,
          }
        : kernelConfig;
      const activeStep = createKernel(activeKernelConfig);

      const runBody = async (): Promise<void> => {
        const cancelContinuations = async (from: HarnessSession): Promise<HarnessSession> => {
          if (!input.continuations?.length) return from;
          const pending = sessionView(currentProjection(ctx), from.state).turn.continuations ?? [];
          if (pending.length === 0) return from;
          return (
            await createKernel({
              ...activeKernelConfig,
              control: async (runtime, store) => {
                for (const { callId, kind } of pending) {
                  await input
                    .continuations!.find((d) => d.kind === kind)
                    ?.cancel(runtime, store, callId);
                }
                return { outcome: { kind: "idle" }, session: store.session() };
              },
            })(from)
          ).session;
        };
        const recovery =
          input.stop === undefined &&
          (input.control === undefined || isCompactControl(input.control))
            ? await settleInterruptedCalls(ctx, session, publish, input.continuations)
            : { exhausted: false, session };
        session = recovery.session;
        const endNow = async (
          from: HarnessSession,
          cause: { readonly hook: string } | { readonly policy: string } | undefined,
          stepsRun: number,
          delivery?: ControlDelivery,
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
                      delivery !== undefined
                        ? { control: delivery, outcome: "completed" }
                        : cause !== undefined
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
          const ctrl = typeof input.control === "string" ? { kind: input.control } : input.control;
          const controlDelivery = "delivery" in ctrl ? ctrl.delivery : undefined;
          if (ctrl.kind === "end") {
            const reason = "reason" in ctrl ? ctrl.reason : undefined;
            await endNow(session, reason ? { policy: reason } : undefined, 0, controlDelivery);
            return;
          }
          let current = ctrl.kind === "clear" ? await cancelContinuations(session) : session;
          if (!turnPosition(currentProjection(ctx)).sessionStarted) {
            current = await applyTransition(
              current,
              unchangedBy(
                admitDeliveries([], {
                  start:
                    input.runtimeIdentity !== undefined ? { runtime: input.runtimeIdentity } : {},
                }),
                sessionView(currentProjection(ctx), current.state).turn,
              ),
              publish,
            );
          }
          const controlled = await createKernel({
            ...activeKernelConfig,
            controlDelivery,
            control:
              ctrl.kind === "clear"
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
                      ...(d.source !== undefined && { source: d.source }),
                      ...(ignoredDroppedAnswerDelivery && {
                        ignored: { reason: "unknown-or-unauthorized-response" },
                      }),
                    })),
                    turnPosition(projection).sessionStarted
                      ? {}
                      : {
                          start:
                            input.runtimeIdentity !== undefined
                              ? { runtime: input.runtimeIdentity }
                              : {},
                        },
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
  agent: SessionAgent,
  facts: readonly SessionEvent[],
  history: HarnessSession["history"],
  isolate: boolean,
  priority?: "foreground" | "background",
): Promise<void> {
  if (facts.length === 0) return;
  try {
    const stack = await agent.harness();
    if (!hasStage(stack, "on")) return;
    const layers = stack.layers.filter((layer) => layer.definition?.on);
    if (layers.length === 0) return;
    const run = () =>
      contextStorage.run(ctx, () =>
        runInReadOnlyState(async () => {
          const eventCtx = harnessObserverContext(ctx, { history });
          for (const layer of layers.toReversed()) {
            const handlers = layer.definition!.on as Readonly<
              Record<string, ((event: SessionEvent, ctx: unknown) => unknown) | undefined>
            >;
            for (const fact of facts) {
              try {
                await handlers[fact.type]?.(fact, eventCtx);
              } catch (error) {
                log.warn("a harness event handler failed", { error, event: fact.type });
              }
            }
          }
        }),
      );
    await (isolate ? runWithIsolatedAsyncContext(run, { priority }) : run());
  } catch (error) {
    log.warn("the harness event handlers could not run", { error });
  }
}

const STATE_LAYOUT_CONTEXT_KEY = "eve.stateLayout";

function serializeCoreContext(ctx: ContextContainer): Record<string, unknown> {
  const serialized = serializeContext(ctx);
  delete serialized[SESSION_AGENT_CONTEXT_KEY_NAME];
  delete serialized[BUNDLE_CONTEXT_KEY_NAME];
  delete serialized[STATE_LAYOUT_CONTEXT_KEY];
  delete serialized[UploadPolicyKey.name];
  return serialized;
}

async function hydrateCoreContext(
  serializedContext: Record<string, unknown> | undefined,
  agent?: SessionAgent,
): Promise<ContextContainer> {
  const initial = new ContextContainer();
  if (agent !== undefined) initial.set(SessionAgentKey, agent);
  if (serializedContext === undefined) return initial;
  const rest = { ...serializedContext };
  delete rest[SESSION_AGENT_CONTEXT_KEY_NAME];
  delete rest[BUNDLE_CONTEXT_KEY_NAME];
  delete rest[UploadPolicyKey.name];
  if (
    rest[STATE_LAYOUT_CONTEXT_KEY] === undefined &&
    Object.keys(rest).some((name) => rest[name] !== undefined && name.startsWith("eve:mount."))
  ) {
    rest[STATE_LAYOUT_CONTEXT_KEY] = 1;
  }
  return await deserializeContext(rest, initial);
}
