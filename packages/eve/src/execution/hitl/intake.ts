import {
  effectiveModelId,
  hasInteractionOpenStage,
  hasInteractionRespondStage,
  hasSteerWorkStage,
  stepCatalog,
} from "#definitions/harness/stack.js";
import type { ModelMessage } from "ai";

import type { ApprovalMemory } from "#approval/evaluation.js";
import { sameResponder } from "#approval/requester-only.js";
import { hostOf } from "#context/core-host.js";
import { AuthKey, SessionKey } from "#context/keys.js";
import { hasNativeAsyncContext } from "#context/container.js";
import { clearTurnSteeredBy, runWithDetachedAuthSnapshot } from "#context/turn-authority.js";
import { recordAnswerResponders } from "#execution/core/core-step.js";
import {
  attemptTelemetryOf,
  commitParkedStep,
  withOwnOutputs,
  type HitlExecutionHandlers,
  type HumanDecisions,
  type HumanInputIntake,
  type ParkBatchInput,
  type ParkBatchStep,
  type SignInInterruptInput,
} from "#execution/core/hitl-handlers.js";
import {
  nowOf,
  parkSession,
  stepSourceOf,
  type SessionStore,
  type StepRuntime,
} from "#execution/core/step-session.js";
import {
  MISSING_DETACHED_OWNER_AUTH_REASON,
  resolveInteractionOwnerAuth,
} from "#execution/core/continuation-auth.js";
import {
  answerValueOf,
  evaluateInteractionRespond,
  initiatorAuthOf,
  shapeOpenedInteraction,
} from "#execution/core/interaction-stage.js";
import {
  createLockQueue,
  scheduleBatchIfConfigured,
} from "#execution/tool-port/tool-scheduling.js";
import { runApprovedCalls, signInReports } from "#execution/hitl/approved-calls.js";
import {
  projectAndFinalizeToolOutput,
  toolOutputScope,
} from "#execution/tool-port/project-tool-output.js";
import { PendingAuthorizationResultKey, SignInCompletedKey } from "#harness/authorization.js";
import type { LimitAsk } from "#harness/hitl/budget-request.js";
import {
  admitAnswers,
  approvalMemory,
  askApprovals,
  askRecheckedApprovals,
  checkResponders,
  clearQueuedInput,
  compactInput,
  expireApprovals,
  expireSignIns,
  INTERACTION_EXPIRED_REASON,
  isEmptyInput,
  isInteractionExpired,
  openDeferredApprovals,
  openLimit,
  queueInput,
  requestLimit,
  requireSignIn,
  resolveHumanIntake,
  responsePolicyRequestIds,
  settleApprovals,
  settleLimit,
  standingAnswers,
  weighResponders,
  withoutResponses,
  withdrawSignIns,
  withdrawUnavailable,
  type ResolvedStepInput,
  type ResponderCheck,
  type RunnableCall,
} from "#harness/hitl/index.js";
import { signInAttemptKey } from "#harness/hitl/sign-ins.js";
import { resolveInlineAuthorizationInterrupt } from "#harness/inline-tool-authorization.js";
import { signInInteractionId, signInRequest } from "#harness/interaction-facts.js";
import { committedMessages, type Transition } from "#harness/session-machine/commit.js";
import { changeHistory } from "#harness/session-machine/history.js";
import {
  batchApprovalAsks,
  batchRunningTasks,
  settledPhase,
  setWorkPhase,
} from "#harness/session-machine/suspended-steps.js";
import {
  completeSignIn,
  runnableCalls,
  saveContinuations,
  settle,
  withdrawInteractions,
} from "#harness/session-machine/transitions.js";
import {
  batchForRequest,
  detachedOwnerOfBatch,
  isDetachedOwnedBatch,
  ownOpenRequestIds,
  turnPosition,
  type ApprovalAsk,
  type ApprovedCall,
  type Batch,
} from "#harness/session-machine/view.js";
import { SessionLimitDeclinedError, throwIfTurnAborted } from "#harness/turn-cancellation.js";
import type { HarnessStepInput, StepResult } from "#harness/types.js";
import { isModelSignInName } from "#models/definition.js";
import { SEARCH_TOOL_NAME } from "#protocol/catalog-tools.js";
import type { InteractionRequest } from "#protocol/session-events/families/interaction.js";
import {
  attachClientContext,
  preserveClientContext,
  readClientContext,
} from "#shared/client-context.js";
import { isObject } from "#shared/guards.js";
import type { JsonObject } from "#shared/json.js";
import { definedFields } from "#shared/objects.js";
import type { SessionAuthContext } from "#shared/session-types.js";
import type { StepCatalog } from "#shared/step-catalog.js";

export { effectiveSessionUsage, enforceBudget } from "#execution/core/budget.js";
export {
  attemptTelemetryOf,
  withOwnOutputs,
  type HitlExecutionHandlers,
  type HumanDecisions,
  type HumanInputIntake,
} from "#execution/core/hitl-handlers.js";

const authPort = (r: Pick<StepRuntime, "ctx" | "hostPorts">) =>
  r.hostPorts?.auth?.authorization ?? hostOf(r.ctx).auth?.authorization;

async function applyEndingSignIns(
  runtime: Pick<StepRuntime, "ctx" | "hostPorts">,
  store: SessionStore,
  transition: Transition,
  history?: readonly ModelMessage[],
) {
  await authPort(runtime)?.settleEndingSignIns(
    runtime.ctx,
    store.session().sessionId,
    store.view().projection.view,
    transition.events,
  );
  await store.apply(transition, history);
}

async function shapeApprovalAsks(
  runtime: StepRuntime,
  store: SessionStore,
  asks: readonly ApprovalAsk[],
): Promise<readonly ApprovalAsk[]> {
  if (!hasInteractionOpenStage(runtime.config.harness) || asks.length === 0) return asks;
  const shaped: ApprovalAsk[] = [];
  for (const ask of asks) {
    const request = await shapeOpenedInteraction(runtime, store, {
      interactionId: ask.interactionId,
      request: ask.request,
      subject: { callId: ask.call.callId },
      toolInput: ask.call.input,
      toolName: ask.call.toolName,
    });
    shaped.push(request === ask.request ? ask : { ...ask, request });
  }
  return shaped;
}

async function openDeferredWithStage(runtime: StepRuntime, store: SessionStore): Promise<void> {
  const current = store.view();
  if (!hasInteractionOpenStage(runtime.config.harness)) {
    await store.apply(openDeferredApprovals(current));
    return;
  }
  const tables = current.projection.view;
  const deferred = current.turn.batches.flatMap((batch) =>
    batchRunningTasks(batch).length > 0
      ? []
      : batchApprovalAsks(batch).filter(
          (request) => tables.interactions[request.interactionId] === undefined,
        ),
  );
  if (deferred.length === 0) return;
  const shaped = await shapeApprovalAsks(runtime, store, deferred);
  const requestsById = new Map(shaped.map((ask) => [ask.interactionId, ask.request]));
  await store.apply(openDeferredApprovals(store.view(), requestsById));
}

async function expireDueSignIns(
  runtime: StepRuntime,
  store: SessionStore,
  now: number,
  extra?: readonly import("#harness/authorization.js").AuthorizationChallenge[],
): Promise<void> {
  const current = store.view();
  const expired = expireSignIns(
    extra?.length ? { ...current, signIns: [...current.signIns, ...extra] } : current,
    now,
    runtime.config.continuations,
  );
  if (expired.events.length === 0) return;
  const pending = runtime.ctx.get(PendingAuthorizationResultKey);
  if (pending !== undefined) {
    const expiredIds = new Set(
      expired.events.flatMap((e) =>
        e.type === "interaction.settled" ? [e.data.interactionId] : [],
      ),
    );
    const kept = pending.filter((r) => !expiredIds.has(signInInteractionId(r)));
    if (kept.length !== pending.length) {
      runtime.ctx.delete(PendingAuthorizationResultKey);
      if (kept.length > 0) runtime.ctx.set(PendingAuthorizationResultKey, kept);
    }
  }
  await applyEndingSignIns(runtime, store, expired);
}

async function expireDueInSession(
  runtime: StepRuntime,
  store: SessionStore,
  options?: { readonly includeBudget?: boolean },
): Promise<{ readonly expiredApprovals: boolean; readonly expiredLimit: boolean }> {
  const now = nowOf(runtime);
  let expiredApprovals = false;
  let expiredLimit = false;

  await expireDueSignIns(runtime, store, now);

  const priorBatches = store.view().turn.batches;
  const expired = expireApprovals(store.view(), now);
  if (expired.events.length > 0) {
    const tools = priorBatches.length ? await toolsOf(runtime, store) : undefined;
    await applyEndingSignIns(
      runtime,
      store,
      tools ? await projectSettledDenials(runtime, store, priorBatches, expired, tools) : expired,
    );
    expiredApprovals = true;
  }

  const currentView = store.view();
  const tables = currentView.projection.view;
  const admitted = standingAnswers(tables);
  const expiredQuestionIds: string[] = [];
  for (const interactionId of ownOpenRequestIds(currentView)) {
    if (admitted.has(interactionId)) continue;
    const row = tables.interactions[interactionId];
    if (row?.request.kind === "question" && isInteractionExpired(row, now)) {
      expiredQuestionIds.push(interactionId);
    }
  }
  if (expiredQuestionIds.length > 0) {
    await store.apply(
      withdrawInteractions(store.view(), expiredQuestionIds, INTERACTION_EXPIRED_REASON, "expired"),
    );
  }

  if (options?.includeBudget === true) {
    const budgetView = store.view();
    const budgetOpen = openLimit(budgetView);
    if (
      budgetOpen !== undefined &&
      !standingAnswers(budgetView.projection.view).has(budgetOpen.row.interactionId)
    ) {
      const limit = settleLimit(budgetView, now);
      if (limit.events.length > 0) {
        await store.apply(limit);
        if (limit.limit?.granted === false) expiredLimit = true;
      }
    }
  }

  return { expiredApprovals, expiredLimit };
}

async function applyInteractionRespondStage(
  runtime: StepRuntime,
  store: SessionStore,
  answered: ResolvedStepInput | undefined,
  check: ResponderCheck,
): Promise<ResponderCheck> {
  if (!hasInteractionRespondStage(runtime.config.harness) || !answered?.answers?.length) {
    return check;
  }
  const currentView = store.view();
  const tables = currentView.projection.view;
  const admit = new Set(check.admit);
  const refusedById = new Map<string, string>();
  const unkeyedRefused: { readonly reason: string; readonly responseId?: string }[] = [];
  for (const entry of check.refused) {
    if (entry.responseId === undefined) unkeyedRefused.push(entry);
    else refusedById.set(entry.responseId, entry.reason);
  }
  const seen = new Set<string>();
  for (const response of answered.answers) {
    const { responseId } = response;
    if (seen.has(responseId)) continue;
    seen.add(responseId);
    if (tables.responses[responseId] !== undefined || Object.hasOwn(check.weigh, responseId)) {
      continue;
    }
    const isAdmitted = admit.has(responseId);
    const priorReason = refusedById.get(responseId);
    if (!isAdmitted && priorReason === undefined) continue;
    const row = tables.interactions[response.interactionId];
    if (row === undefined || row.status !== "open") continue;
    const found = batchForRequest(currentView, response.interactionId);
    const call =
      found?.work.call !== undefined
        ? { input: found.work.call.input, name: found.work.call.toolName }
        : "callId" in row.subject && tables.calls[row.subject.callId] !== undefined
          ? {
              input: tables.calls[row.subject.callId]!.input,
              name: tables.calls[row.subject.callId]!.capability.name,
            }
          : row.origin?.call;
    const responderAuth =
      response.responder !== undefined
        ? response.responder
        : answered.auth !== undefined
          ? answered.auth
          : currentRequester(runtime);
    const coreDecision =
      priorReason !== undefined
        ? ({ reason: priorReason, status: "rejected" } as const)
        : ({ status: "allowed" } as const);
    const ownerAuth = resolveInteractionOwnerAuth({
      ...(found?.batch !== undefined && { batch: found.batch }),
      interaction: row,
      turn: currentView.turn,
    });
    if (ownerAuth.kind === "missing-detached-auth") {
      admit.delete(responseId);
      refusedById.set(responseId, MISSING_DETACHED_OWNER_AUTH_REASON);
      continue;
    }
    const decision = await evaluateInteractionRespond(runtime, store, {
      answer: answerValueOf(response),
      coreDecision,
      initiator:
        ownerAuth.kind === "resolved" ? ownerAuth.auth : initiatorAuthOf(runtime.ctx, found?.batch),
      interactionId: response.interactionId,
      request: row.request,
      responder: responderAuth,
      ...(call !== undefined && { toolInput: call.input, toolName: call.name }),
    });
    if (decision.status === "rejected") {
      admit.delete(responseId);
      refusedById.set(responseId, decision.reason);
    }
  }
  return {
    admit: [...admit],
    refused: [
      ...unkeyedRefused,
      ...[...refusedById.entries()].map(([responseId, reason]) => ({ reason, responseId })),
    ],
    weigh: check.weigh,
  };
}

async function parkForSignIn(
  runtime: StepRuntime,
  store: SessionStore,
  options: Omit<Parameters<typeof requireSignIn>[1], "requestsById" | "waitOn">,
  history?: readonly ModelMessage[],
) {
  let requestsById: Map<string, InteractionRequest> | undefined;
  if (hasInteractionOpenStage(runtime.config.harness)) {
    const currentView = store.view();
    const { turnId } = turnPosition(currentView.projection);
    const tables = currentView.projection.view;
    requestsById = new Map<string, InteractionRequest>();
    for (const challenge of options.challenges) {
      const interactionId = signInInteractionId(challenge);
      if (tables.interactions[interactionId] !== undefined) continue;
      const subject =
        challenge.candidateId !== undefined && tables.responses[challenge.candidateId] !== undefined
          ? ({ responseId: challenge.candidateId } as const)
          : ({ turnId } as const);
      const base = signInRequest(challenge, { subject });
      const matchingCall = options.calls?.find((c) => c.connections.includes(challenge.name))?.call;
      const shaped = await shapeOpenedInteraction(runtime, store, {
        interactionId,
        request: base.request,
        subject,
        ...(matchingCall !== undefined && {
          toolInput: matchingCall.input,
          toolName: matchingCall.toolName,
        }),
      });
      requestsById.set(interactionId, shaped);
    }
  }
  await applyEndingSignIns(
    runtime,
    store,
    requireSignIn(store.view(), {
      ...options,
      ...(requestsById !== undefined && { requestsById }),
      waitOn: authPort(runtime)?.stepSignInWaiter(runtime.ctx, store.session().sessionId),
    }),
    history,
  );
  return parkSession(runtime, store);
}

export async function admitHumanInput(
  runtime: StepRuntime,
  store: SessionStore,
  input: HarnessStepInput | undefined,
  options: { readonly takeQueued: boolean },
): Promise<HumanInputIntake> {
  const { config, ctx } = runtime;
  const view = () => store.view();
  const apply = (t: Transition) => store.apply(t);
  const now = nowOf(runtime);
  const completions = config.signInCompletions;
  await expireDueSignIns(
    runtime,
    store,
    now,
    completions?.challenges.filter((c) => {
      const row = view().projection.view.interactions[signInInteractionId(c)];
      return row !== undefined && isInteractionExpired(row, now);
    }),
  );
  if (completions?.challenges.length) {
    const tables = view().projection.view;
    const active = completions.challenges.filter((c) => {
      const row = tables.interactions[signInInteractionId(c)];
      return row === undefined || row.status === "open";
    });
    if (active.length > 0) {
      await apply(completeSignIn(view(), { completions: active, declined: completions.declined }));
    }
  }
  const weighed = await weighResponders(view(), {
    ctx,
    ...(hasInteractionRespondStage(config.harness) && {
      evaluateRespond: async ({
        answer,
        batch,
        coreDecision,
        interactionId,
        request,
        responder,
      }) => {
        const currentView = view();
        const row = currentView.projection.view.interactions[interactionId];
        const ownerAuth = resolveInteractionOwnerAuth({
          batch,
          ...(row !== undefined && { interaction: row }),
          turn: currentView.turn,
        });
        if (ownerAuth.kind === "missing-detached-auth") {
          return { reason: MISSING_DETACHED_OWNER_AUTH_REASON, status: "rejected" } as const;
        }
        return await evaluateInteractionRespond(runtime, store, {
          answer,
          coreDecision,
          initiator: ownerAuth.kind === "resolved" ? ownerAuth.auth : initiatorAuthOf(ctx, batch),
          interactionId,
          request: row?.request ?? request.request,
          responder,
          toolInput: request.call.input,
          toolName: request.call.toolName,
        });
      },
    }),
    now,
    tools: () => toolsOf(runtime, store),
  });
  await apply(weighed);
  if (weighed.clientContext !== undefined) {
    await apply(queueInput(view(), attachClientContext({}, weighed.clientContext)));
  }
  if (weighed.unavailable.length) {
    await apply(
      withdrawUnavailable(view(), {
        interactionIds: weighed.unavailable,
        searchable: (await toolsOf(runtime, store)).get(SEARCH_TOOL_NAME) !== undefined,
      }),
    );
  }
  if (weighed.challenges.length) {
    return {
      kind: "stop",
      result: await parkForSignIn(runtime, store, {
        challenges: weighed.challenges,
        queued: input,
      }),
    };
  }
  const expired = await expireDueInSession(runtime, store, { includeBudget: true });
  const priorQueued = options.takeQueued ? view().turn.queued : undefined;
  const limit = openLimit(view());
  const intake = resolveHumanIntake({
    hasOpenLimit: limit !== undefined,
    input,
    queued: priorQueued,
    typedAnswersAllowed: config.typedAnswers !== false,
    view: view(),
  });
  if (priorQueued !== undefined) await apply(clearQueuedInput(view()));
  const delivered = intake.rawInput ?? intake.input;
  const typedMessage = "typedMessage" in intake ? intake.typedMessage : intake.input?.message;
  const messaged =
    (delivered?.message !== undefined && typedMessage !== undefined) ||
    intake.displayMessage !== undefined;
  const steer = messaged && limit === undefined;
  const answered = steer
    ? await withdrawSteeredSignIns(runtime, store, intake.input)
    : intake.input;
  const check = await applyInteractionRespondStage(
    runtime,
    store,
    answered,
    checkResponders(view(), answered, now, ctx),
  );
  const consumedMessage = answered?.messageConsumed === true;
  const answerOnly =
    input !== undefined &&
    !hasRunnableInput(input, consumedMessage) &&
    intake.displayMessage === undefined;
  const incomingContext = readClientContext(input);
  const contextId = Object.keys(check.weigh)[0];
  const deferContext =
    answerOnly && !check.admit.length && contextId !== undefined && incomingContext !== undefined;
  const checked = deferContext
    ? {
        ...check,
        weigh: Object.fromEntries(
          Object.entries(check.weigh).map(([id, pending]) => [id, { ...pending, contextId }]),
        ),
      }
    : check;
  if (checked.admit.length && answered?.answers) {
    const admitted = new Set(checked.admit);
    recordAnswerResponders(
      ctx,
      view().projection.view,
      answered.answers.filter((a) => admitted.has(a.responseId)),
      answered.auth ?? null,
    );
  }
  await apply(
    admitAnswers(view(), {
      check: checked,
      delivery: answered,
      ignoredDeliveryIds: intake.ignoredDeliveryIds,
      ...(deferContext && { responderContext: { [contextId]: incomingContext } }),
    }),
  );
  if (contextId !== undefined) {
    const compacted = compactInput(withoutResponses(answered));
    await apply(
      queueInput(view(), deferContext ? preserveClientContext(compacted, priorQueued) : compacted),
    );
    return { kind: "stop", result: { outcome: { kind: "continue" }, session: store.session() } };
  }
  if (runtime.consumeDeferCallerSteeredClear() && !consumedMessage && messaged) {
    clearSteeredBy(runtime);
  }
  const droppedIncoming =
    answerOnly &&
    (!!input.answers?.length || (consumedMessage && priorQueued?.message === undefined)) &&
    !check.admit.length;
  const remaining = withoutResponses(answered);
  return {
    consumedMessage,
    ...(expired.expiredApprovals && { expiredApprovals: true }),
    ...(expired.expiredLimit && { expiredLimit: true }),
    input: droppedIncoming ? withoutUnadmittedIncoming(remaining, input, priorQueued) : remaining,
    kind: "run",
    message: consumedMessage ? undefined : (intake.displayMessage ?? delivered?.message),
    opensTurn: droppedIncoming
      ? hasTurnInput(priorQueued)
      : hasTurnInput(delivered) || hasTurnInput(answered),
    steer: steer && !consumedMessage,
  };
}

export async function settleHumanInput(
  runtime: StepRuntime,
  store: SessionStore,
  intake: Extract<HumanInputIntake, { readonly kind: "run" }>,
  options?: { readonly preserveBatchOwners?: ReadonlySet<string> },
): Promise<HumanDecisions> {
  const now = nowOf(runtime);
  const limit = settleLimit(store.view(), now);
  if (limit.events.length) await store.apply(limit);
  const expired = await expireDueInSession(runtime, store);
  const priorBatches = store.view().turn.batches;
  const tools = priorBatches.length ? await toolsOf(runtime, store) : undefined;
  const settled = settleApprovals(store.view(), {
    ...(options?.preserveBatchOwners !== undefined && {
      preserveBatchOwners: options.preserveBatchOwners,
    }),
    steer: intake.steer,
  });
  await store.apply(
    tools ? await projectSettledDenials(runtime, store, priorBatches, settled, tools) : settled,
  );
  const view = store.view();
  const approved = view.turn.batches.flatMap((batch) =>
    runnableCalls(view, batch).map((approval) => ({ approval, batch })),
  );
  const caller = currentRequester(runtime);
  if (
    caller &&
    approved.some(({ approval, batch }) => {
      if (approval.interactionId === undefined || isDetachedOwnedBatch(view.turn, batch)) {
        return false;
      }
      const responder = approval.responder ?? batch.requester ?? null;
      return responder !== null && sameResponder(caller, responder);
    })
  ) {
    clearSteeredBy(runtime);
  }
  const effectiveLimit =
    limit.limit ?? (intake.expiredLimit === true ? { granted: false } : undefined);
  return {
    approved,
    limit: effectiveLimit,
    settledApprovals:
      settled.answered || intake.expiredApprovals === true || expired.expiredApprovals,
  };
}

export async function applyHumanDecisions(
  runtime: StepRuntime,
  store: SessionStore,
  decided: HumanDecisions,
): Promise<StepResult | undefined> {
  if (decided.limit?.granted === false) throw new SessionLimitDeclinedError();
  await store.apply(settle(store.view(), { results: [] }, runtime.config.continuations));
  return runApproved(runtime, store, decided.approved);
}

async function runApproved(
  runtime: StepRuntime,
  store: SessionStore,
  approved: readonly RunnableCall[],
) {
  if (!approved.length) return undefined;
  const view = () => store.view();
  const byBatch = new Map<Batch, ApprovedCall[]>();
  for (const { approval, batch } of approved) {
    const list = byBatch.get(batch);
    if (list) list.push(approval);
    else byBatch.set(batch, [approval]);
  }
  const claimed = new Set<string>();
  const baseTools = await toolsOf(runtime, store);
  const { interactions } = view().projection.view;
  const groups = [...byBatch].map(([parked, approvals]) => ({
    approvals: approvals.map((call) => ({
      ...call,
      signIns: (call.signIns ?? []).filter((ch) => {
        const key = signInAttemptKey(ch);
        if (claimed.has(key) || interactions[signInInteractionId(ch)]?.status !== "open")
          return false;
        claimed.add(key);
        return true;
      }),
    })),
    parked,
    tools: parked.owner === undefined ? baseTools : withOwnOutputs(baseTools),
  }));
  const calls = groups.flatMap((g) => g.approvals);
  runtime.setFrameworkTools(
    new Set(
      groups.flatMap(({ approvals, tools }) =>
        approvals.map((a) => a.call.toolName).filter((n) => tools.get(n)?.frameworkTool === true),
      ),
    ),
  );
  const signIns = signInReports({ publish: store.publish, view });
  runtime.ctx.setVirtualContext(SignInCompletedKey, signIns.completed(calls));
  let ran: PromiseSettledResult<
    {
      readonly parked: (typeof groups)[number]["parked"];
      readonly tools: (typeof groups)[number]["tools"];
    } & Awaited<ReturnType<typeof runApprovedCalls>>
  >[];
  try {
    const allApprovals = groups.flatMap((g) => g.approvals);
    const modelId = effectiveModelId(runtime.ctx);
    const sharedSchedule =
      allApprovals.length > 1
        ? await scheduleBatchIfConfigured(
            runtime.config.harness,
            store,
            allApprovals.map((a) => a.call),
            modelId === undefined ? undefined : { id: modelId },
          )
        : undefined;
    const sharedLockQueue =
      sharedSchedule !== undefined && sharedSchedule.size > 0 ? createLockQueue() : undefined;
    const runGroup = async ({ approvals, parked, tools }: (typeof groups)[number]) => {
      const detachedOwner = detachedOwnerOfBatch(view().turn, parked);
      const executeGroup = async (groupCtx: typeof runtime.ctx) => ({
        ...(await runApprovedCalls({
          abortSignal: runtime.config.abortSignal,
          approvalMemory: approvalMemory(store.view()),
          approvals,
          beforeToolStart: async () => void (await runtime.config.checkpoint?.(store.session())),
          continuations: runtime.config.continuations,
          ctx: groupCtx,
          event: parked.key,
          ...(parked.excludedTools !== undefined && { excludedTools: parked.excludedTools }),
          ...(sharedLockQueue !== undefined && { lockQueue: sharedLockQueue }),
          messages: store.session().history,
          ...(parked.owner !== undefined && { programCall: true }),
          publish: store.publish,
          responderOf: (a) => a.responder,
          ...(sharedSchedule !== undefined && { schedule: sharedSchedule }),
          signIns,
          telemetry: attemptTelemetryOf(runtime, store, approvals[0]!.call.callId),
          tools,
          view,
          ...(detachedOwner === undefined &&
            hasSteerWorkStage(runtime.config.harness) &&
            runtime.config.steeringSignal !== undefined && {
              yieldSignal: runtime.config.steeringSignal,
            }),
        })),
        parked,
        tools,
      });
      return detachedOwner !== undefined
        ? await runWithDetachedAuthSnapshot(runtime.ctx, detachedOwner.task?.authSnapshot, (c) =>
            executeGroup(c ?? runtime.ctx),
          )
        : await executeGroup(runtime.ctx);
    };
    const hasDetachedGroup = groups.some(
      ({ parked }) => detachedOwnerOfBatch(view().turn, parked) !== undefined,
    );
    if (hasNativeAsyncContext || !hasDetachedGroup) {
      ran = await Promise.allSettled(groups.map(runGroup));
    } else {
      ran = [];
      for (const group of groups) {
        try {
          ran.push({ status: "fulfilled", value: await runGroup(group) });
        } catch (reason) {
          ran.push({ reason, status: "rejected" });
        }
      }
    }
  } finally {
    runtime.ctx.delete(SignInCompletedKey);
  }
  const fulfilled = ran.flatMap((g) => (g.status === "fulfilled" ? [g.value] : []));
  const rejected = ran.find((g) => g.status === "rejected");
  if (rejected?.status === "rejected") throw rejected.reason;
  const continuations = fulfilled.flatMap((r) => r.continuations);
  const asks = fulfilled.flatMap((r) => r.approvals);
  if (continuations.length) await store.apply(saveContinuations(view(), continuations));
  const projectionScope = toolOutputScope(runtime, store);
  const settledResults = (
    await Promise.all(
      fulfilled.map((run) =>
        run.parked.owner !== undefined
          ? run.settled
          : Promise.all(
              run.settled.map(async (item) => {
                const toolInput = run.parked.work[item.part.toolCallId]?.call.input;
                const output = await projectAndFinalizeToolOutput(projectionScope, {
                  callId: item.part.toolCallId,
                  definition: run.tools.get(item.part.toolName),
                  output: item.part.output,
                  ...(toolInput !== undefined && { toolInput }),
                  toolName: item.part.toolName,
                });
                return output === item.part.output
                  ? item
                  : { ...item, part: { ...item.part, output } };
              }),
            ),
      ),
    )
  ).flat();
  await store.apply(settle(view(), { results: settledResults }, runtime.config.continuations));
  if (asks.length) {
    const shapedAsks = await shapeApprovalAsks(runtime, store, asks);
    await store.apply(
      askRecheckedApprovals(view(), {
        requests: shapedAsks,
        responseAuthRequiredRequestIds: fulfilled.flatMap((r) =>
          responsePolicyRequestIds(r.tools, r.approvals),
        ),
      }),
    );
  }
  throwIfTurnAborted(runtime.config.abortSignal);
  const signIn = resolveInlineAuthorizationInterrupt({
    signIns: fulfilled.flatMap((r) => r.signIns),
  });
  if (!signIn) return undefined;
  const byCallId = new Map(calls.map((a) => [a.call.callId, a]));
  return parkForSignIn(
    runtime,
    store,
    {
      calls: signIn.calls.map((s) => {
        const approval = byCallId.get(s.call.callId);
        return approval ? { ...s, approval } : s;
      }),
      challenges: signIn.challenges,
    },
    store.session().history,
  );
}

const stepTools = /*#__PURE__*/ new WeakMap<StepRuntime, Promise<StepCatalog>>();

async function projectSettledDenials<T extends Transition>(
  runtime: StepRuntime,
  store: SessionStore,
  priorBatches: readonly Batch[],
  settled: T,
  tools: StepCatalog,
): Promise<T> {
  let changed = false;
  let scope: ReturnType<typeof toolOutputScope> | undefined;
  const batches = await Promise.all(
    settled.turn.batches.map(async (batch, index) => {
      if (batch.owner !== undefined) return batch;
      const prior = priorBatches[index];
      let nextBatch = batch;
      for (const [callId, work] of Object.entries(batch.work)) {
        if (
          work.phase.kind !== "settled" ||
          (work.phase.result.type !== "execution-denied" &&
            work.phase.result.type !== "error-json") ||
          prior?.work[callId]?.phase.kind === "settled"
        ) {
          continue;
        }
        const output = await projectAndFinalizeToolOutput(
          (scope ??= toolOutputScope(runtime, store)),
          {
            callId,
            definition: tools.get(work.call.toolName),
            outcome: "denied",
            output: work.phase.result,
            toolInput: work.call.input,
            toolName: work.call.toolName,
          },
        );
        if (output !== work.phase.result) {
          changed = true;
          nextBatch = setWorkPhase(nextBatch, callId, () => settledPhase(output));
        }
      }
      return nextBatch;
    }),
  );
  return changed ? { ...settled, turn: { ...settled.turn, batches } } : settled;
}

function toolsOf(runtime: StepRuntime, store: SessionStore) {
  let tools = stepTools.get(runtime);
  if (!tools) {
    tools = stepCatalog(stepSourceOf(runtime, store));
    stepTools.set(runtime, tools);
    tools.catch(() => stepTools.delete(runtime));
  }
  return tools;
}

async function withdrawSteeredSignIns(
  runtime: StepRuntime,
  store: SessionStore,
  input: ResolvedStepInput | undefined,
): Promise<ResolvedStepInput | undefined> {
  const names = [
    ...new Set(
      store
        .view()
        .signIns.map((ch) =>
          isModelSignInName(ch.name) ? (ch.challenge.displayName ?? ch.name) : ch.name,
        ),
    ),
  ];
  if (!names.length) return input;
  await applyEndingSignIns(
    runtime,
    store,
    withdrawSignIns(
      store.view(),
      "Cancelled because a new message arrived.",
      runtime.config.continuations,
    ),
  );
  return {
    ...input,
    context: [
      ...(input?.context ?? []),
      `Sign-in to ${names.join(", ")} was cancelled because the user sent a new message instead, and it won't be asked for again in this turn. If the new message still needs it, tell the user the action needs that access and that they can ask again to sign in.`,
    ],
  };
}

const hasTurnInput = (i: HarnessStepInput | undefined) =>
  !!i && (i.message !== undefined || !!i.answers?.length || !!i.context?.length);

const hasRunnableInput = (i: HarnessStepInput | undefined, consumed: boolean) =>
  !!i &&
  ((i.message !== undefined && !consumed) ||
    !!i.context?.length ||
    !!i.history?.length ||
    i.outputSchema !== undefined ||
    !!i.runtimeActionResults?.length);

function withoutUnadmittedIncoming(
  base: HarnessStepInput | undefined,
  incoming: HarnessStepInput,
  priorQueued: HarnessStepInput | undefined,
) {
  if (!base) return undefined;
  const prior = new Set(priorQueued?.deliveries?.map((d) => d.deliveryId));
  const drop = new Set(
    (incoming.deliveries ?? []).map((d) => d.deliveryId).filter((id) => !prior.has(id)),
  );
  const deliveries = base.deliveries?.filter((d) => !drop.has(d.deliveryId));
  const stripped = preserveClientContext(
    compactInput({ ...base, deliveries: deliveries?.length ? deliveries : undefined }),
    priorQueued,
  );
  return isEmptyInput(stripped) ? undefined : stripped;
}

function clearSteeredBy(runtime: Pick<StepRuntime, "ctx">) {
  clearTurnSteeredBy(runtime.ctx);
  const cur = runtime.ctx.get(SessionKey);
  if (cur?.auth.steeredBy !== undefined) {
    runtime.ctx.setVirtualContext(
      SessionKey,
      Object.freeze({ ...cur, auth: { current: cur.auth.current, initiator: cur.auth.initiator } }),
    );
  }
}

function currentRequester(runtime: Pick<StepRuntime, "ctx">): SessionAuthContext | null {
  const auth = runtime.ctx.get(AuthKey) ?? runtime.ctx.get(SessionKey)?.auth.current ?? null;
  return auth?.principalType === "anonymous" ? null : auth;
}

export async function parkBatch(
  runtime: StepRuntime,
  store: SessionStore,
  step: ParkBatchStep,
  batch: ParkBatchInput,
): Promise<StepResult> {
  const asks = batch.asks ?? [];
  const signIn = resolveInlineAuthorizationInterrupt({ signIns: batch.signIns ?? [] });
  const parkedResult = await commitParkedStep(runtime, store, step, batch, {
    ...(asks.length > 0 && {
      applyParked: async (parked) => {
        const shapedAsks =
          parked.tasks.length > 0 ? asks : await shapeApprovalAsks(runtime, store, asks);
        const next = askApprovals(
          store.view(),
          definedFields({
            ...parked,
            requester: currentRequester(runtime),
            requests: shapedAsks,
            responseAuthRequiredRequestIds: responsePolicyRequestIds(step.tools, shapedAsks),
          }),
        );
        await store.apply(next, [...store.session().history, ...committedMessages(next)]);
      },
    }),
    skipDispatch: signIn !== undefined,
  });
  if (!signIn) return parkedResult;
  const enrolled = new Set(signIn.calls.map((c) => c.call.callId));
  const connections = signIn.challenges.map((c) => c.name);
  const contIds = new Set((batch.continuations ?? []).map((c) => c.callId));
  const toStopped = (callId: string, toolName: string, input: unknown) => ({
    call: definedFields({
      callId,
      input: isObject(input) ? (input as JsonObject) : {},
      toolName,
      version: step.tools.get(toolName)?.version,
    }),
    connections,
  });
  const contCalls = contIds.size
    ? step.messages.flatMap((m) =>
        m.role === "assistant" && Array.isArray(m.content)
          ? m.content.flatMap((p) =>
              p.type === "tool-call" && contIds.has(p.toolCallId) && !enrolled.has(p.toolCallId)
                ? [toStopped(p.toolCallId, p.toolName, p.input)]
                : [],
            )
          : [],
      )
    : [];
  return stopForSignIn(runtime, store, {
    ...signIn,
    calls: [...signIn.calls, ...contCalls],
  });
}

export const stopForSignIn = (
  runtime: StepRuntime,
  store: SessionStore,
  signIn: SignInInterruptInput,
): Promise<StepResult> =>
  parkForSignIn(
    runtime,
    store,
    { calls: signIn.calls, challenges: signIn.challenges, requester: currentRequester(runtime) },
    store.session().history,
  );

export async function requestBudgetContinuation(
  runtime: StepRuntime,
  store: SessionStore,
  messages: readonly ModelMessage[],
  ask: LimitAsk,
): Promise<StepResult> {
  store.setSession(changeHistory(store.session(), { extend: messages }));
  if (openLimit(store.view())?.row.interactionId !== ask.interactionId) {
    const { turnId } = turnPosition(store.view().projection);
    const request = await shapeOpenedInteraction(runtime, store, {
      interactionId: ask.interactionId,
      request: ask.request,
      subject: { turnId },
    });
    await store.apply(requestLimit(store.view(), { ...ask, request }), store.session().history);
  }
  return parkSession(runtime, store);
}

export const humanInputContext = (
  store: Pick<SessionStore, "view">,
): { readonly approvalMemory: ApprovalMemory } => ({
  approvalMemory: approvalMemory(store.view()),
});

export const defaultHitlHandlers: HitlExecutionHandlers = {
  admitHumanInput: async (runtime, store, input, options) => {
    await openDeferredWithStage(runtime, store);
    return await admitHumanInput(runtime, store, input, options);
  },
  applyHumanDecisions,
  expireInteractions: async (runtime, store) => {
    await expireDueInSession(runtime, store);
  },
  humanInputContext,
  parkBatch,
  requestBudgetContinuation,
  settleHumanInput,
  stopForSignIn,
};
