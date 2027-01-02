import {
  ownCallbacks,
  ResumeSignInKey,
  settleSignIns,
  type SignInAnswer,
  signInsAnswered,
  signInsEnded,
} from "#execution/hitl/sign-in-callbacks.js";
import { mergeCoreHost } from "#context/core-host.js";
import type { RemoteChildBinding, RemoteReplySecretBinding } from "#execution/child-binding.js";
import type { RunAgentSessions } from "#execution/run-host.js";
import { createWorkflowChildSessionsHostPort } from "#execution/agent-sessions/child-sessions-port.js";
import { createSessionWorkflowRunsPort } from "#execution/tools/workflow/runs-port.js";
import type { StartWorkflowToolRun } from "#execution/tools/workflow/start.js";
import { createEveCoreHost } from "#hosts/register-eve-host.js";
import { createToolChannelTo } from "#execution/tools/channel-to.js";
import { channelOf } from "#definitions/frame.js";
import { bindTurnCallerContext } from "#hosts/workflow/subagents/parent-notification.js";
import type { Commit, HandleEventFn } from "#harness/types.js";
import { deriveSessionTitle } from "#execution/eve-workflow-attributes.js";
import type { EveAttributeValue } from "#shared/normalize-attributes.js";
import { defaultDeliverResult } from "#channel/adapter.js";
import { withLiveChannelState } from "#channel/live-channel-state.js";
import { type ContextContainer, contextStorage } from "#context/container.js";
import { startSessionPrewarmers } from "#execution/session/step-scope/prewarm.js";
import { readSessionSchedule, turnCapabilities } from "#context/session-schedule.js";
import { runStep, withContextScope } from "#execution/session/step-scope/run-step.js";
import { sessionProvider } from "#execution/session/step-scope/providers/session.js";
import {
  ConnectionRegistryKey,
  connectionProvider,
} from "#execution/session/step-scope/providers/connection.js";
import {
  sandboxProvider,
  sessionSandboxIdleTimeoutMs,
} from "#execution/session/step-scope/providers/sandbox.js";
import { markSandboxRunning } from "#sandbox/state.js";
import {
  AuthKey,
  ScheduleIdKey,
  ScheduleInstanceKey,
  OccurrenceIdKey,
  InitiatorAuthKey,
  SessionTitleKey,
  ParentSessionKey,
  SandboxKey,
  SessionPredecessorKey,
  SessionKey,
  CapabilitiesKey,
  ChannelDeliveryKey,
  ChannelInstrumentationKey,
  HandleEventKey,
  ToolChannelKey,
  ToolStubsKey,
  TaskOutputObserverKey,
  SteeredByKey,
} from "#context/keys.js";
import { ChannelKey } from "#execution/session/runtime-context-keys.js";
import { resolveRuntimeModelReference } from "#models/resolve-model.js";
import { sessionAgent } from "#definitions/agent.js";
import { deserializeContext, serializeContext } from "#execution/session/serialize-context.js";
import { bindSessionInstrumentation } from "#instrumentation/runtime.js";
import { RuntimeActionSettlementTimesKey } from "#execution/runtime-action-settlement-state.js";
import { readPendingHistory, withoutPendingHistory } from "#execution/session/pending-history.js";
import * as agentTraceState from "#instrumentation/tracing/eve/agent-trace-context-store.js";
import {
  matchAuthorizationCallbacks,
  type MatchedAuthorizationCallback,
} from "#execution/authorization-callback-match.js";
import {
  isTurnCancellation,
  throwIfTurnAborted,
  TurnCancelledError,
} from "#harness/turn-cancellation.js";
import { setChannelContext } from "#execution/channel-context.js";
import { isBetweenTurns, storedProjection, turnPosition } from "#harness/session-machine/view.js";
import {
  currentProjection,
  enterSessionProjectionAt,
  recordAppliedSession,
  saveSessionProjection,
} from "#harness/session-machine/current.js";
import {
  commitTransitions,
  saveTransition,
  dropClosedRecords,
  sessionView,
} from "#harness/session-machine/commit.js";
import { matchSignIns } from "#harness/session-machine/host-transitions.js";
import { receive } from "#harness/session-machine/transitions.js";
import type { DeliverPayload, SessionAuthContext } from "#channel/types.js";
import { coalesceTurnInputs, validateHarnessModelMessages } from "#harness/messages.js";
import type {
  HarnessSession,
  HarnessStepInput,
  SignInCompletions,
  StepInput,
  StepResult,
} from "#harness/types.js";
import { attributeAnswers } from "#execution/session/answer-caller.js";
import { resolvePostDeliverPrincipal, resolvePreDeliverPrincipal } from "#kernel/principal.js";
import { openRequests } from "#protocol/session-projection/reader.js";
import type {
  DurableStepResult,
  SuspendedStatusKeepalive,
  TurnStepInput,
  TurnStepResult,
} from "#execution/session/turn-step-types.js";
import { pausedOrParked, resolveSessionStepResult } from "#execution/session/turn-step-result.js";
import { withSessionStateDelta } from "#execution/session/step-state-delta.js";
import {
  foldOrphanedLines,
  openSessionEventPublisher,
  readOrphanedLines,
  type Entered,
} from "#execution/publish-session-events.js";
import {
  readInterruptedAttempt,
  recoverInterruptedStep,
} from "#hosts/workflow/session/interrupted-step.js";
import {
  appendTurnDeliveryIds,
  replaceTurnDeliveryIds,
  setTurnInitiatorIfUnset,
  setTurnSteeredBy,
} from "#context/turn-authority-host.js";
import { createLogger, formatError } from "#context/logging.js";
import { planAdmission, type DeliveryAdmission } from "#execution/session/delivery-facts.js";
import { getAdapterKind } from "#channel/adapter.js";
import { admitDeliveries } from "#harness/session-machine/deliveries.js";
import { eventsOf } from "#harness/publication.js";
import { createTurnEventHandler } from "#execution/session/turn-event-handler.js";
import { forgetSessionLive } from "#definitions/cached-slot.js";
import {
  installStack as installDefinitions,
  restoreStack as restoreDefinitions,
} from "#runtime-stack/runtime-effects.js";
import { bindMemoryInstrumentation } from "#memory/definition.js";
import { dropClosedSignInResults } from "#connections/auth-ports.js";
import {
  mergePendingAuthorizationResults,
  PendingAuthorizationResultKey,
} from "#harness/authorization.js";
import {
  recordSignInCallbackSecret,
  revokeSignInCallbackSecret,
  revokeSignInCallbackSecretsForEvents,
  revokeSignInCallbackSecretsForUrls,
} from "#execution/connections/sign-in-secret.js";
import {
  CallbackBaseUrlKey,
  RecordSignInCallbackSecretKey,
  RevokeSignInCallbackSecretKey,
} from "#execution/hitl/authorization-attempts.js";
import { readHitlState } from "#harness/hitl/index.js";
import {
  createDurableSessionValues,
  readDurableSession,
} from "#execution/durable-session-store.js";
import { defaultContinuationDrivers } from "#execution/default-continuation-drivers.js";
import { clearSession, createKernel } from "#execution/core/kernel-host.js";
import { defaultHitlHandlers } from "#execution/hitl/intake.js";
import { compactHistory } from "#execution/compaction/control.js";
import { resolveInstalledPackageInfo } from "#internal/application/package.js";
import { buildRuntimeIdentity, type CreateRuntime } from "#execution/node-step.js";
import { hasDelegatedSessionContext } from "#execution/delegated-session-context.js";
import { reconcileSessionContinuationToken } from "#execution/reconcile-session-continuation-token.js";
import { hydrateDurableSession } from "#execution/session.js";
import { toolStubPlayback, type ToolStubHost } from "#execution/tool-stub-host.js";
import { observeToolOutput } from "#tool-stubs/execute.js";
import { ToolStubPlaybackKey } from "#execution/session/step-scope/providers/tool-stubs-key.js";
import { canContinueModelCallBatch, runSlice } from "#execution/core/model-call-batching.js";
import {
  createCancelledModelCallBatchResult,
  type CompletedModelCallCheckpoint,
} from "#execution/cancelled-model-call-batch.js";
import type { AuthorizationChallenge } from "#harness/authorization.js";
import { signInInteractionId } from "#harness/interaction-facts.js";
import { SIGN_IN_DECLINED } from "#harness/hitl/sign-ins.js";
import { signInDelivery, type DurableHost } from "#execution/hosts.js";
import type { SessionView } from "#protocol/session-projection/tables.js";
import type { AuthorizationCallback } from "#shared/connection-types.js";

export type { TurnStepInput };

const log = createLogger("execution.turn-step");

interface PendingStepAttributes {
  lastWritten?: Record<string, EveAttributeValue>;
  title?: Promise<void>;
  usage?: Record<string, EveAttributeValue>;
  usageWrite?: Promise<void>;
}

interface PendingInstrumentationFlush {
  flush?: () => Promise<void>;
  inFlight?: Promise<void>;
}

function ensureInstrumentationFlush(
  pending: PendingInstrumentationFlush,
  options?: { readonly force?: boolean },
): Promise<void> {
  const flush = pending.flush;
  if (flush === undefined) return Promise.resolve();
  if (pending.inFlight !== undefined && options?.force !== true) return pending.inFlight;
  const invoke = async (): Promise<void> => {
    try {
      await flush();
    } catch (error) {
      log.warn("instrumentation flush failed", { error: formatError(error) });
    }
  };
  pending.inFlight = pending.inFlight === undefined ? invoke() : pending.inFlight.then(invoke);
  return pending.inFlight;
}

function sameAttributes(
  a: Record<string, EveAttributeValue>,
  b: Record<string, EveAttributeValue> | undefined,
): boolean {
  if (b === undefined) return false;
  const aKeys = Object.keys(a);
  const bKeys = Object.keys(b);
  if (aKeys.length !== bKeys.length) return false;
  for (const key of aKeys) {
    if (a[key] !== b[key]) return false;
  }
  return true;
}

function recordPendingUsage(
  pending: PendingStepAttributes,
  attributes: Record<string, EveAttributeValue>,
): void {
  const next: Record<string, EveAttributeValue> = { ...pending.usage };
  for (const [key, value] of Object.entries(attributes)) {
    if (value !== undefined) next[key] = value;
  }
  pending.usage = next;
}

function writePendingUsage(pending: PendingStepAttributes, host: SessionStepHost): Promise<void> {
  const usage = pending.usage;
  if (usage !== undefined) {
    pending.usage = undefined;
    const previous = pending.usageWrite;
    pending.usageWrite = (async () => {
      await previous;
      if (sameAttributes(usage, pending.lastWritten)) return;
      await host.setAttributes(usage);
      pending.lastWritten = usage;
    })().catch(() => {});
  }
  return pending.usageWrite ?? Promise.resolve();
}

export interface SessionStepHost {
  readonly agentSessions?: RunAgentSessions;
  readonly callbackBaseUrl?: string;
  setAttributes(attributes: Record<string, EveAttributeValue>): Promise<void>;
  readonly createRuntime: CreateRuntime;
  readonly recordRemoteBinding?: (
    parentSessionId: string,
    binding: RemoteChildBinding,
  ) => Promise<void>;
  readonly recordRemoteReplySecret?: (
    parentSessionId: string,
    secret: string,
    binding: Omit<RemoteReplySecretBinding, "active">,
  ) => Promise<void>;
  readonly startWorkflowRun?: StartWorkflowToolRun;
  readonly toolStubs?: ToolStubHost;
  readonly deliver?: DurableHost["deliver"];
}

export function turnStepOn(
  host: SessionStepHost,
): (input: TurnStepInput) => Promise<TurnStepResult> {
  return async (input) =>
    await withSessionStateDelta(input, (state) =>
      runSessionStep(
        {
          ...state,
          serializedContext: bindTurnCallerContext(state.caller, state.serializedContext),
        },
        host,
      ),
    );
}

async function runSessionStep(
  input: Entered<TurnStepInput>,
  host: SessionStepHost,
): Promise<DurableStepResult> {
  const pendingAttributes: PendingStepAttributes = {};
  const pendingFlush: PendingInstrumentationFlush = {};
  let keepLive = false;
  try {
    const result = await runSessionStepBody(input, pendingAttributes, pendingFlush, host);
    keepLive = result.action === "continue" || result.action === "paused";
    return result;
  } finally {
    if (!keepLive) forgetSessionLive(input.sessionState.sessionId);
    const usageWrite = writePendingUsage(pendingAttributes, host);
    const instrumentationFlush = ensureInstrumentationFlush(pendingFlush);
    try {
      await pendingAttributes.title;
    } finally {
      await Promise.all([usageWrite, instrumentationFlush]);
    }
  }
}

async function runSessionStepBody(
  input: Entered<TurnStepInput>,
  pendingAttributes: PendingStepAttributes,
  pendingFlush: PendingInstrumentationFlush,
  host: SessionStepHost,
): Promise<DurableStepResult> {
  const rawDelivery = input.input?.delivery;
  let delivery = rawDelivery;
  const runtimeResults = input.input?.runtimeResults;

  let durableSession = readDurableSession(input.sessionState);
  const ctx = await deserializeContext(input.serializedContext);
  const checkpointProjection = storedProjection(durableSession.state);
  const orphaned = await readOrphanedLines({
    sessionId: durableSession.sessionId,
    position: checkpointProjection.view.position,
    sessionWritable: input.sessionWritable,
    rerun: input.recover !== undefined || input.rerun,
  });
  const interrupted =
    orphaned.length > 0 || input.recover !== undefined
      ? readInterruptedAttempt(checkpointProjection.view.position, orphaned)
      : undefined;
  enterSessionProjectionAt(ctx, foldOrphanedLines(checkpointProjection, orphaned));
  const adapter = ctx.require(ChannelKey);
  const agent = sessionAgent(ctx);

  if (host.callbackBaseUrl !== undefined) ctx.set(CallbackBaseUrlKey, host.callbackBaseUrl);

  const matchedSignIns = await matchStepSignIns(
    durableSession,
    checkpointProjection,
    delivery,
    ctx,
    host,
  );
  durableSession = matchedSignIns.durableSession;
  delivery = matchedSignIns.delivery;
  const completedAuths = matchedSignIns.completedAuths;
  const deferredExternalSignIns = matchedSignIns.deferredExternalSignIns;

  const hasMessagePayload =
    delivery?.payloads.some((payload) => payload.message !== undefined) === true;
  if (hasMessagePayload && delivery !== undefined) applyScheduleContext(ctx, delivery.schedule);

  const previousAuth = ctx.get(AuthKey);
  const previousSteeredBy = ctx.get(SteeredByKey);
  const hadInitiator = ctx.has(InitiatorAuthKey);
  const initialEmissionState = turnPosition(checkpointProjection);
  const startedBetweenTurns = isBetweenTurns(checkpointProjection);
  const hasOpenApproval =
    !startedBetweenTurns &&
    openRequests(checkpointProjection.view).some((row) => row.request.kind === "approval");

  const prePrincipal = resolvePreDeliverPrincipal({
    deliveryAuth: delivery?.auth,
    deliverySteeredBy: delivery?.steeredBy,
    hasDelivery: delivery !== undefined,
    hasMessagePayload,
    hasOpenApproval,
    preserveAuthAttributes: delivery?.preserveAuthAttributes,
    principalPolicy: delivery?.principalPolicy,
    previousAuth,
    previousSteeredBy,
    sessionStarted: initialEmissionState.sessionStarted,
    startedBetweenTurns,
  });
  if (prePrincipal.turnAuth !== previousAuth && prePrincipal.turnAuth !== undefined) {
    ctx.set(AuthKey, prePrincipal.turnAuth);
  }
  if (prePrincipal.setInitiator !== undefined) {
    setTurnInitiatorIfUnset(ctx, prePrincipal.setInitiator);
  }
  if (prePrincipal.steeredBy !== undefined) setSteeredBy(ctx, prePrincipal.steeredBy);

  const requester =
    delivery === undefined
      ? completedAuths?.find(({ challenge }) => challenge.candidateId === undefined)?.challenge
          .requester
      : undefined;
  if (requester !== undefined) ctx.set(AuthKey, requester);
  let initialSession: HarnessSession = {
    ...hydrateDurableSession(durableSession),
    history: validateHarnessModelMessages(input.history),
  };
  const sandboxIdleTimeoutMs = (session: HarnessSession) => {
    const channel = ctx.get(ChannelKey);
    return sessionSandboxIdleTimeoutMs({
      agent,
      channelKind: channel?.kind,
      channelState: channel?.state,
      sandboxState: session.sandboxState,
      sessionId: durableSession.sessionId,
    });
  };
  const instrumentation = bindSessionInstrumentation({
    agentName: agent.id,
    ctx,
    rootSessionId: initialSession.rootSessionId ?? initialSession.sessionId,
    sessionId: initialSession.sessionId,
  });
  pendingFlush.flush = instrumentation?.flush;
  bindMemoryInstrumentation(ctx, instrumentation?.memory);
  if (
    !initialEmissionState.sessionStarted &&
    !ctx.has(SessionTitleKey) &&
    !ctx.has(ParentSessionKey)
  ) {
    const message = rawDelivery?.payloads.find((payload) => payload.message !== undefined)?.message;
    const title = deriveSessionTitle(rawDelivery?.title ?? message);
    if (title !== undefined) {
      ctx.set(SessionTitleKey, title);
      pendingAttributes.title = host.setAttributes({ "$eve.title": title });
    }
  }

  if (rawDelivery !== undefined) {
    await contextStorage.run(ctx, () =>
      instrumentation?.preparePreamble({
        sequence: initialEmissionState.sequence,
        sessionStarted: initialEmissionState.sessionStarted,
      }),
    );
    instrumentation?.prepareDelivery(rawDelivery);
  }

  const hookCancellation = new AbortController();
  const publisher = openSessionEventPublisher({
    cancelTurn:
      input.input?.control === undefined
        ? () => hookCancellation.abort(new TurnCancelledError())
        : undefined,
    ctx,
    origin: "own",
    sessionWritable: input.sessionWritable,
  });
  const { adapterCtx } = publisher.dispatcher;
  const abortSignal =
    input.abortSignal === undefined
      ? hookCancellation.signal
      : AbortSignal.any([input.abortSignal, hookCancellation.signal]);
  try {
    const sessionUsageLimit = agent.settings.limits?.sessionUsage;
    let compacted = false;
    const emitTurnEvent = createTurnEventHandler({
      abortSignal,
      canCancelTurn: input.input?.control === undefined,
      conversation: initialSession.history,
      hookCancellation,
      publisher,
    });
    const handleEvent: HandleEventFn = async (publication, messages) => {
      const events = eventsOf(publication);
      const completesCompaction = events.some(
        (event) =>
          event.type === "context.settled" &&
          event.data.kind === "compaction" &&
          event.data.outcome === "completed",
      );
      if (completesCompaction) compacted = true;
      await revokeSignInCallbackSecretsForEvents(currentProjection(ctx).view, events);
      if (deferredExternalSignIns.size > 0 && host.deliver !== undefined) {
        const baseUrl = ctx.get(CallbackBaseUrlKey);
        if (baseUrl !== undefined) {
          const own = ownCallbacks(durableSession.sessionId, baseUrl);
          const tables = currentProjection(ctx).view;
          const settled = events.flatMap((event) => {
            if (event.type !== "interaction.settled") return [];
            const { interactionId, outcome, reason } = event.data;
            if (!deferredExternalSignIns.delete(interactionId)) return [];
            if (outcome === "accepted" || outcome === "declined") {
              const signIn = tables.interactions[interactionId]?.request.signIn;
              return signIn === undefined
                ? []
                : signInsAnswered(tables, { interactionId, outcome, signIn }, own);
            }
            return signInsEnded(tables, { interactionId, reason: reason ?? outcome }, own);
          });
          if (settled.length > 0) {
            await settleSignIns(signInDelivery(host.deliver), settled);
          }
        }
      }
      await emitTurnEvent(publication, messages);
    };
    const previousAdapterState =
      delivery !== undefined && !startedBetweenTurns
        ? structuredClone(adapterCtx.state)
        : undefined;
    let resolved: HarnessStepInput | undefined;
    let admission: DeliveryAdmission | undefined;
    if (delivery !== undefined) {
      const delivered: { payload: DeliverPayload; input: StepInput | undefined }[] = [];
      const pendingHistory = delivery.payloads.some((payload) => payload.message !== undefined)
        ? readPendingHistory(durableSession.state)
        : [];
      let accepted = 0;
      for (const payload of delivery.payloads) {
        const deliveredPayload =
          delivery.auth === undefined ? payload : { ...payload, auth: delivery.auth };
        if (delivery.reply === true) {
          delivered.push({ input: { message: payload.message }, payload });
          continue;
        }
        const result = adapter.deliver
          ? await contextStorage.run(ctx, () => adapter.deliver!(deliveredPayload, adapterCtx))
          : defaultDeliverResult(deliveredPayload);
        if (result === undefined || result === null) {
          delivered.push({ input: undefined, payload });
          continue;
        }
        const history = [...(accepted === 0 ? pendingHistory : []), ...(payload.history ?? [])];
        accepted += 1;
        delivered.push({
          input: history.length === 0 ? result : { ...result, history },
          payload,
        });
      }
      admission = planAdmission({
        channelKind: ctx.get(ChannelInstrumentationKey)?.kind ?? getAdapterKind(adapter),
        delivery: rawDelivery ?? delivery,
        status: (deliveryId) => currentProjection(ctx).view.deliveries[deliveryId]?.status,
        payloads: delivered,
      });
      if (accepted > 0 && pendingHistory.length > 0) {
        initialSession = { ...initialSession, state: withoutPendingHistory(initialSession.state) };
      }
      resolved =
        admission.inputs.length === 0 ? undefined : admission.inputs.reduce(coalesceTurnInputs);
      if (resolved !== undefined && delivery.auth !== undefined && resolved.auth === undefined) {
        resolved = { ...resolved, auth: delivery.auth };
      }
      if (
        resolved !== undefined &&
        resolved.message !== undefined &&
        (delivery.urlGrants?.length ?? 0) > 0
      ) {
        resolved = {
          ...resolved,
          urlGrants: [...(resolved.urlGrants ?? []), ...delivery.urlGrants!],
        };
      }
    }
    const open = openRequests(storedProjection(durableSession.state).view);
    const openIds = new Set(open.map((row) => row.interactionId));
    const openQuestionIds = new Set(
      open.filter((row) => row.request.kind === "question").map((row) => row.interactionId),
    );
    const resolvedHasMessage = resolved?.message !== undefined;
    const hasIncomingLiveAnswers =
      !resolvedHasMessage &&
      (resolved?.answers ?? []).some((answer) => openIds.has(answer.interactionId));
    const answers =
      delivery?.auth === undefined
        ? undefined
        : attributeAnswers({
            owner:
              startedBetweenTurns && !hasIncomingLiveAnswers ? undefined : (previousAuth ?? null),
            responder: delivery.auth,
            state: durableSession.state,
            stepInput: resolved,
          });
    if (answers !== undefined) resolved = answers;
    const ignoredActiveDelivery =
      delivery !== undefined && resolved === undefined && !startedBetweenTurns;
    const retainedAnswers = resolved?.answers ?? [];
    const hasLiveAnswers =
      !resolvedHasMessage && retainedAnswers.some((answer) => openIds.has(answer.interactionId));
    const hasQuestionAnswers =
      hasLiveAnswers && retainedAnswers.some((answer) => openQuestionIds.has(answer.interactionId));
    const postPrincipal = resolvePostDeliverPrincipal({
      currentAuth: ctx.get(AuthKey),
      deferCallerSteeredClear: prePrincipal.deferCallerSteeredClear,
      deliveryAuth: delivery?.auth,
      deliverySteeredBy: delivery?.steeredBy,
      hadInitiator,
      hasAnswers: hasLiveAnswers,
      hasQuestionAnswers,
      hasDelivery: delivery !== undefined,
      ignoredActiveDelivery,
      preserveAuthAttributes: delivery?.preserveAuthAttributes,
      principalPolicy: delivery?.principalPolicy,
      previousAuth,
      previousSteeredBy,
      resolvedHasMessage,
      sessionStarted: initialEmissionState.sessionStarted,
      startedBetweenTurns,
    });
    if (postPrincipal.clearInitiator) ctx.delete(InitiatorAuthKey);
    ctx.set(AuthKey, postPrincipal.turnAuth ?? null);
    if (postPrincipal.steeredBy !== undefined) setSteeredBy(ctx, postPrincipal.steeredBy);
    const shouldDeferCallerClear = postPrincipal.shouldDeferCallerClear;
    if (ignoredActiveDelivery) {
      adapterCtx.state = previousAdapterState!;
    } else {
      if (rawDelivery?.payloads.some((payload) => payload.message !== undefined)) {
        const ids = rawDelivery.deliveryMetadata?.map((entry) => entry.deliveryId) ?? [];
        if (initialEmissionState.turnId) {
          appendTurnDeliveryIds(ctx, ids);
        } else {
          replaceTurnDeliveryIds(ctx, ids);
        }
      } else if (
        !initialEmissionState.sessionStarted &&
        ctx.get(ChannelDeliveryKey) !== undefined
      ) {
        replaceTurnDeliveryIds(ctx, [ctx.require(ChannelDeliveryKey).deliveryId]);
      }
    }
    if (runtimeResults !== undefined) {
      if (runtimeResults.acceptedAtMsByCallId !== undefined) {
        ctx.set(RuntimeActionSettlementTimesKey, runtimeResults.acceptedAtMsByCallId);
      }
      resolved = {
        ...resolved,
        delegatedUsage: runtimeResults.delegatedUsage,
        runtimeActionResults: runtimeResults.results,
      };
    }
    const wakes = [
      ...(input.input?.continuationWake !== undefined ? [input.input.continuationWake] : []),
      ...(input.input?.continuationWakes ?? []),
    ];
    if (wakes.length > 0) {
      resolved = { ...resolved, continuationWakes: wakes };
    }

    if (rawDelivery !== undefined) {
      const updatedAdapter = { ...adapter, state: { ...adapterCtx.state } };
      setChannelContext(ctx, updatedAdapter);
    }

    let admissionChangedSession = false;
    const admissionFacts = (runtime: ReturnType<typeof buildRuntimeIdentity>): Commit => {
      if (admission === undefined || admitDeliveries(admission.deliveries).length === 0)
        return admitDeliveries([]);
      const parent = ctx.get(ParentSessionKey);
      return admitDeliveries(admission.deliveries, {
        start: turnPosition(currentProjection(ctx)).sessionStarted
          ? undefined
          : {
              parent:
                parent === undefined
                  ? undefined
                  : { callId: parent.callId, sessionId: parent.sessionId },
              predecessor: ctx.get(SessionPredecessorKey),
              runtime,
            },
      });
    };
    const publishAdmission = async (runtime: ReturnType<typeof buildRuntimeIdentity>) => {
      const facts = admissionFacts(runtime);
      if (facts.length === 0) return;
      const created = sessionProvider.create(ctx, initialSession, resolved?.metadata);
      ctx.setVirtualContext(SessionKey, created.value);
      const registry = await connectionProvider.create(ctx, initialSession);
      if (registry !== undefined) ctx.setVirtualContext(ConnectionRegistryKey, registry.value);
      const sandbox = await sandboxProvider.create(ctx, initialSession);
      if (sandbox !== undefined) ctx.setVirtualContext(SandboxKey, sandbox.value);
      const publish = instrumentation?.createHandleEvent({ handleEvent }) ?? handleEvent;
      try {
        await contextStorage.run(ctx, () => publish(facts));
      } finally {
        await publisher.drain().finally(() => registry?.value.dispose());
        if (sandbox !== undefined) {
          const sandboxState = await sandbox.value.captureState();
          if (
            JSON.stringify(sandboxState) !== JSON.stringify(initialSession.sandboxState ?? null)
          ) {
            admissionChangedSession = true;
            initialSession = { ...initialSession, sandboxState };
          }
        }
      }
    };

    const consumeCancelledInput = async (): Promise<boolean> => {
      const projection = currentProjection(ctx);
      const waiting = (resolved?.deliveries ?? []).filter(
        ({ deliveryId }) => projection.view.deliveries[deliveryId]?.status === "admitted",
      );
      if (waiting.length === 0) return false;
      const received = commitTransitions([
        receive(sessionView(projection, initialSession.state), { deliveries: waiting }),
      ]);
      const emit = createTurnEventHandler({
        abortSignal,
        canCancelTurn: false,
        conversation: initialSession.history,
        hookCancellation: new AbortController(),
        publisher,
      });
      const publish = instrumentation?.createHandleEvent({ handleEvent: emit }) ?? emit;
      await contextStorage.run(ctx, () => publish(received));
      return true;
    };

    if (
      delivery !== undefined &&
      resolved === undefined &&
      startedBetweenTurns &&
      isBetweenTurns(currentProjection(ctx)) &&
      interrupted?.settledTurn === undefined &&
      interrupted?.sessionEnded === undefined
    ) {
      await publishAdmission(buildRuntimeIdentity(agent)).catch(ignoreTurnCancellation);
      void ensureInstrumentationFlush(pendingFlush);
      const aliased = saveSessionProjection(
        reconcileSessionContinuationToken(ctx, initialSession),
        ctx,
      );
      const nextSerializedContext = serializeContext(ctx);
      const nextValues =
        aliased === initialSession && !admissionChangedSession
          ? { history: input.history, sessionState: input.sessionState }
          : createDurableSessionValues(aliased);

      return pausedOrParked(aliased, {
        serializedContext: nextSerializedContext,
        ...nextValues,
      });
    }

    const runtimeIdentity = buildRuntimeIdentity(agent);
    let restoration: Promise<void> | undefined;
    const prepareDefinitions = (session: HarnessSession): Promise<void> => {
      return (restoration ??= (async () => {
        const revision = await agent.revision();
        await contextStorage.run(ctx, () =>
          restoreDefinitions(ctx, {
            abortSignal,
            conversation: session.history,
            restoreLive: !startedBetweenTurns,
            revision,
          }),
        );
      })());
    };
    if (interrupted !== undefined) {
      initialSession = markSandboxRunning(
        initialSession,
        await sandboxIdleTimeoutMs(initialSession),
      );
      const recovered = await recoverInterruptedStep({
        admission: admissionFacts(runtimeIdentity),
        attempt: interrupted,
        control:
          input.input?.control === undefined
            ? undefined
            : { delivery: input.input.controlDelivery, kind: input.input.control },
        ctx,
        failed: input.recover,
        publish: async (events, session) => {
          const scoped = await withContextScope(
            ctx,
            session,
            async (current) => {
              await prepareDefinitions(current);
              const emit = createTurnEventHandler({
                abortSignal,
                canCancelTurn: false,
                conversation: current.history,
                hookCancellation: new AbortController(),
                publisher,
              });
              const publish = instrumentation?.createHandleEvent({ handleEvent: emit }) ?? emit;
              await publish(events);
              return { result: undefined, session: current };
            },
            { drain: publisher.drain },
          );
          return scoped.session;
        },
        session: initialSession,
        stepInput: resolved,
      });
      if ("result" in recovered) {
        void ensureInstrumentationFlush(pendingFlush);
        if (recovered.result.action === "done") await publisher.writer.close().catch(() => {});
        return recovered.result;
      }
      initialSession = recovered.session;
      resolved = recovered.stepInput;
    }
    try {
      await prepareDefinitions(initialSession);
    } catch (error) {
      if (!isTurnCancellation(error) || !abortSignal.aborted) throw error;
    }

    try {
      await publishAdmission(runtimeIdentity);
    } catch (error) {
      if (!isTurnCancellation(error)) throw error;
    }

    const modelCallsPerStep = agent.settings.modelCallsPerStep ?? 1;
    const capabilities = turnCapabilities(ctx.get(CapabilitiesKey), readSessionSchedule(ctx));
    const resolveModel = agent.resolveModel ?? ((ref) => resolveRuntimeModelReference(ref));
    const typedAnswers = !hasDelegatedSessionContext(input.serializedContext);
    const harness = await agent.harness();

    const runHarnessStep = async (
      lifecycleSession: HarnessSession,
      stepInput: HarnessStepInput | undefined,
      signInCompletions: SignInCompletions | undefined,
      lastCall: boolean,
      deferCallerSteeredClear: boolean,
    ): Promise<StepResult> => {
      let startedWorkflowRun = false;
      const workflowRuns =
        host.startWorkflowRun === undefined
          ? undefined
          : createSessionWorkflowRunsPort({
              ctx,
              onRunActivity: () => {
                startedWorkflowRun = true;
              },
              session: () => lifecycleSession,
              startRun: host.startWorkflowRun,
            });
      const sessions =
        host.agentSessions === undefined
          ? undefined
          : createWorkflowChildSessionsHostPort({
              agentSessions: host.agentSessions,
              ctx,
              onActivity: () => {
                startedWorkflowRun = true;
              },
              recordRemoteBinding: host.recordRemoteBinding,
              recordRemoteReplySecret: host.recordRemoteReplySecret,
            });
      const hostOverrides =
        workflowRuns === undefined && sessions === undefined
          ? undefined
          : {
              ...(sessions !== undefined && { sessions }),
              ...(workflowRuns !== undefined && { workflowRuns }),
            };
      const step = createKernel({
        abortSignal,
        capabilities,
        control:
          input.input?.control === "clear"
            ? clearSession
            : input.input?.control === "compact"
              ? compactHistory
              : undefined,
        continuations: defaultContinuationDrivers(),
        controlDelivery: input.input?.controlDelivery,
        ctx,
        defaultSettings: {
          compactionModel: agent.settings.compaction?.model,
          reasoning: agent.settings.reasoning,
          thresholdPercent: agent.settings.compaction?.thresholdPercent,
        },
        deferCallerSteeredClear,
        eagerToolExecution: agent.settings.eagerToolExecution === true,
        environment: process.env.NODE_ENV ?? "unknown",
        eveVersion: resolveInstalledPackageInfo().version,
        handleEvent,
        harness,
        hitl: defaultHitlHandlers,
        hostPorts:
          hostOverrides === undefined
            ? createEveCoreHost()
            : mergeCoreHost(createEveCoreHost(), { host: hostOverrides }),
        instrumentation: instrumentation?.prepareExecution(),
        resolveModel,
        runtimeIdentity,
        sessionUsageLimit,
        setAttributes: async (attributes) => {
          recordPendingUsage(pendingAttributes, attributes);
          if (lastCall) void writePendingUsage(pendingAttributes, host);
        },
        signInCompletions,
        steeringSignal: input.steeringSignal,
        typedAnswers,
      });
      const result = await step(lifecycleSession, stepInput);
      if (!startedWorkflowRun) return result;
      return {
        ...result,
        session: markSandboxRunning(result.session, await sandboxIdleTimeoutMs(result.session)),
      };
    };

    let completedModelCall: CompletedModelCallCheckpoint | undefined;
    let stepResult: StepResult;
    try {
      if (input.recover?.stopped === true) throw new TurnCancelledError();
      throwIfTurnAborted(abortSignal);
      const context = input.input?.context;
      if (context !== undefined && resolved?.message !== undefined) {
        resolved = { ...resolved, context: [...(resolved.context ?? []), ...context] };
      }
      const slice = await runSlice({
        steeringSignal: input.steeringSignal,
        initialInput: resolved,
        initialSession,
        maxSteps: modelCallsPerStep,
        runStep: async ({ firstCall, lastCall, session, stepInput }) => {
          const result = await runStep(
            ctx,
            session,
            async (enrichedSession) => {
              if (firstCall && input.input?.control === undefined) {
                startSessionPrewarmers(ctx, "turn");
              }
              if (host.callbackBaseUrl !== undefined) {
                ctx.setVirtualContext(CallbackBaseUrlKey, host.callbackBaseUrl);
              }
              ctx.setVirtualContext(HandleEventKey, handleEvent);
              if (host.deliver !== undefined)
                ctx.setVirtualContext(ResumeSignInKey, signInDelivery(host.deliver));
              ctx.setVirtualContext(
                RecordSignInCallbackSecretKey,
                ({ attemptId, connectionName, secret, sessionId }) =>
                  recordSignInCallbackSecret(sessionId, secret, { attemptId, connectionName }),
              );
              ctx.setVirtualContext(RevokeSignInCallbackSecretKey, ({ secret, sessionId }) =>
                revokeSignInCallbackSecret(sessionId, secret),
              );
              const stubs = ctx.get(ToolStubsKey);
              if (stubs !== undefined) {
                ctx.setVirtualContext(ToolStubPlaybackKey, toolStubPlayback(host.toolStubs, stubs));
                ctx.setVirtualContext(TaskOutputObserverKey, observeToolOutput);
              }
              ctx.setVirtualContext(ToolChannelKey, {
                get channel() {
                  return withLiveChannelState(channelOf(ctx), {
                    getState: () => adapterCtx.state,
                    persist: publisher.dispatcher.saveChannelState,
                  });
                },
                to: createToolChannelTo({
                  createRuntime: host.createRuntime,
                  delegated: hasDelegatedSessionContext(input.serializedContext),
                  loadAgent: () => agent,
                }),
              });
              const schemaSession =
                firstCall && resolved?.outputSchema !== undefined
                  ? { ...enrichedSession, outputSchema: resolved.outputSchema }
                  : enrichedSession;
              await installDefinitions(ctx);
              const completions =
                firstCall && completedAuths !== undefined
                  ? signInCompletionsOf(completedAuths)
                  : undefined;
              const harnessResult = await runHarnessStep(
                schemaSession,
                stepInput,
                completions,
                lastCall,
                firstCall && shouldDeferCallerClear,
              );
              if (
                !canContinueModelCallBatch({
                  lastCall,
                  steeringSignal: input.steeringSignal,
                  result: harnessResult,
                  projection: currentProjection(ctx),
                })
              ) {
                void writePendingUsage(pendingAttributes, host);
                void ensureInstrumentationFlush(pendingFlush);
              }
              await publisher.finish({ announce: stoppedForPerson(harnessResult) });
              return harnessResult;
            },
            { drain: publisher.drain },
          );
          if (result.outcome.kind !== "settled") throwIfTurnAborted(abortSignal);
          const saved = { ...result, session: saveSessionProjection(result.session, ctx) };
          recordAppliedSession(ctx, saved.session);
          completedModelCall = { result: saved, serializedContext: serializeContext(ctx) };
          return saved;
        },
      });
      stepResult = slice;
    } catch (error) {
      void writePendingUsage(pendingAttributes, host);
      if (!isTurnCancellation(error) && !abortSignal.aborted) {
        void ensureInstrumentationFlush(pendingFlush, { force: true });
        throw error;
      }
      const consumed = completedModelCall === undefined ? await consumeCancelledInput() : false;
      void ensureInstrumentationFlush(pendingFlush, { force: consumed });
      await publisher.drain();
      return createCancelledModelCallBatchResult({
        beforeBatchContext: input.serializedContext,
        checkpoint: completedModelCall,
        ctx,
        initialSession,
        sandboxIdleTimeoutMs: await sandboxIdleTimeoutMs(
          completedModelCall?.result.session ?? initialSession,
        ),
        stepInput: resolved,
      });
    }

    void writePendingUsage(pendingAttributes, host);
    void ensureInstrumentationFlush(pendingFlush);
    await publisher.drain();
    const aliased = saveSessionProjection(
      dropClosedRecords(
        reconcileSessionContinuationToken(ctx, stepResult.session),
        currentProjection(ctx),
      ),
      ctx,
    );
    agentTraceState.pruneAgentTraceState(ctx, aliased.sessionId, aliased.state);
    dropClosedSignInResults(ctx);
    const nextSerializedContext = serializeContext(ctx);
    stepResult = { ...stepResult, session: aliased };

    const resolvedResult = resolveSessionStepResult(stepResult, nextSerializedContext);
    const statusKeepalive = suspendedStatusKeepaliveFor(ctx, resolvedResult);
    const durableResult =
      resolvedResult.action === "paused" && statusKeepalive !== undefined
        ? { ...resolvedResult, statusKeepalive }
        : resolvedResult;
    if (durableResult.action === "done") await publisher.writer.close();
    return compacted ? { ...durableResult, compacted: true } : durableResult;
  } finally {
    void ensureInstrumentationFlush(pendingFlush);
    await publisher.release();
  }
}

function suspendedStatusKeepaliveFor(
  ctx: ContextContainer,
  result: DurableStepResult,
): SuspendedStatusKeepalive | undefined {
  if (result.action !== "paused" || (result.on !== "continuations" && result.on !== "tasks")) {
    return undefined;
  }
  const adapter = ctx.get(ChannelKey);
  const keepalive = adapter?.statusKeepalive;
  if (keepalive === undefined) return undefined;
  if (keepalive.shouldRefresh !== undefined && !keepalive.shouldRefresh(adapter?.state ?? {})) {
    return undefined;
  }
  const firstRefreshMs = keepalive.firstRefreshMs?.(adapter?.state ?? {});
  return {
    ...(firstRefreshMs !== undefined && { firstRefreshMs }),
    intervalMs: keepalive.intervalMs,
    maxRefreshes: keepalive.maxRefreshes,
  };
}

function signInCompletionsOf(matches: readonly MatchedAuthorizationCallback[]): SignInCompletions {
  return {
    challenges: matches.map(({ challenge }) => challenge),
    declined: new Set(
      matches.flatMap(({ result }) =>
        result.callback.params.error === SIGN_IN_DECLINED ? [result.attemptId] : [],
      ),
    ),
    deferred: new Set(
      matches.flatMap(({ result }) =>
        result.callback.params.error !== SIGN_IN_DECLINED &&
        (result.source === "external" || result.callback.params.error !== undefined)
          ? [result.attemptId]
          : [],
      ),
    ),
  };
}

function stoppedForPerson(result: StepResult): boolean {
  return (
    result.outcome.kind === "idle" ||
    (result.outcome.kind === "waiting" && result.outcome.hold?.kind !== "tasks")
  );
}

function ignoreTurnCancellation(error: unknown): void {
  if (!isTurnCancellation(error)) throw error;
}

function setSteeredBy(ctx: ContextContainer, steeredBy: readonly SessionAuthContext[]): void {
  setTurnSteeredBy(ctx, steeredBy);
}

function ownSignInAnswer(
  tables: SessionView,
  challenge: AuthorizationChallenge,
  callback: AuthorizationCallback,
): SignInAnswer | undefined {
  const interactionId = signInInteractionId(challenge);
  const signIn = tables.interactions[interactionId]?.request.signIn;
  const error = callback.params["error"];
  if (signIn === undefined || (error !== undefined && error !== SIGN_IN_DECLINED)) return undefined;
  return { interactionId, outcome: error === undefined ? "accepted" : "declined", signIn };
}

function applyScheduleContext(
  ctx: ContextContainer,
  schedule:
    | { readonly definition: string; readonly instance?: string; readonly occurrenceId?: string }
    | undefined,
): void {
  ctx.delete(ScheduleIdKey);
  ctx.delete(ScheduleInstanceKey);
  ctx.delete(OccurrenceIdKey);
  if (schedule === undefined) return;
  ctx.set(ScheduleIdKey, schedule.definition);
  if (schedule.instance !== undefined) ctx.set(ScheduleInstanceKey, schedule.instance);
  if (schedule.occurrenceId !== undefined) ctx.set(OccurrenceIdKey, schedule.occurrenceId);
}

async function matchStepSignIns(
  durableSession: ReturnType<typeof readDurableSession>,
  checkpointProjection: ReturnType<typeof storedProjection>,
  delivery: NonNullable<TurnStepInput["input"]>["delivery"],
  ctx: ContextContainer,
  host: SessionStepHost,
): Promise<{
  readonly completedAuths: ReturnType<typeof matchAuthorizationCallbacks>["matches"] | undefined;
  readonly deferredExternalSignIns: Set<string>;
  readonly delivery: NonNullable<TurnStepInput["input"]>["delivery"];
  readonly durableSession: ReturnType<typeof readDurableSession>;
}> {
  dropClosedSignInResults(ctx);
  const deferredExternalSignIns = new Set<string>();
  const { signIns } = readHitlState(durableSession.state);
  if (signIns.length === 0 || delivery === undefined) {
    return { completedAuths: undefined, deferredExternalSignIns, delivery, durableSession };
  }
  const { matches, remainingPayloads } = matchAuthorizationCallbacks(signIns, delivery.payloads);
  const remaining = { ...delivery, payloads: remainingPayloads };
  if (matches.length === 0) {
    return {
      completedAuths: undefined,
      deferredExternalSignIns,
      delivery: remaining,
      durableSession,
    };
  }
  await revokeSignInCallbackSecretsForUrls(matches.map(({ challenge }) => challenge.hookUrl));
  const isDeferredExternal = (result: MatchedAuthorizationCallback["result"]): boolean =>
    result.source === "external" && result.callback.params.error !== SIGN_IN_DECLINED;
  for (const { challenge, result } of matches) {
    if (isDeferredExternal(result)) {
      deferredExternalSignIns.add(signInInteractionId(challenge));
    }
  }
  const baseUrl = ctx.get(CallbackBaseUrlKey);
  if (baseUrl !== undefined && host.deliver !== undefined) {
    const own = ownCallbacks(durableSession.sessionId, baseUrl);
    const tables = checkpointProjection.view;
    const immediate = matches.flatMap(({ challenge, result }) => {
      if (isDeferredExternal(result)) return [];
      const answer = ownSignInAnswer(tables, challenge, result.callback);
      if (answer !== undefined) return signInsAnswered(tables, answer, own);
      const error = result.callback.params["error"];
      return error === undefined
        ? []
        : signInsEnded(
            tables,
            { interactionId: signInInteractionId(challenge), reason: error },
            own,
          );
    });
    if (immediate.length > 0) {
      await settleSignIns(signInDelivery(host.deliver), immediate);
    }
  }
  ctx.set(
    PendingAuthorizationResultKey,
    mergePendingAuthorizationResults(
      ctx.get(PendingAuthorizationResultKey),
      matches.map((match) => match.result),
    ),
  );
  const view = sessionView(checkpointProjection, durableSession.state);
  const transition = matchSignIns(view, {
    attemptIds: matches.map((match) => match.result.attemptId),
  });
  if (transition.events.length !== 0) throw new Error("matchSignIns must not emit events.");
  return {
    completedAuths: matches,
    deferredExternalSignIns,
    delivery: remainingPayloads.length === 0 ? undefined : remaining,
    durableSession: saveTransition(durableSession, transition),
  };
}
