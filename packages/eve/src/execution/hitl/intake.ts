import { sameResponder } from "#approval/requester-only.js";
import type { ApprovalMemory } from "#approval/evaluation.js";
import type { SessionAuthContext } from "#shared/session-types.js";
import { AuthKey, SessionKey } from "#context/keys.js";
import { recordAnswerResponders } from "#execution/core/core-step.js";
import { clearTurnSteeredBy } from "#context/turn-authority.js";
import type { ModelMessage } from "ai";
import { committedMessages, type Transition } from "#harness/session-machine/commit.js";
import { changeHistory } from "#harness/session-machine/history.js";
import { stepCatalog } from "#definitions/harness/stack.js";
import { SEARCH_TOOL_NAME } from "#protocol/catalog-tools.js";
import { cancelPromotedTasks } from "#harness/execute-tool.js";
import { resolveInlineAuthorizationInterrupt } from "#harness/inline-tool-authorization.js";
import {
  completeSignIn,
  runnableCalls,
  saveContinuations,
  settle,
} from "#harness/session-machine/transitions.js";
import { type ApprovedCall, type Batch } from "#harness/session-machine/view.js";
import { signInAttemptKey } from "#harness/hitl/sign-ins.js";
import { isModelSignInName } from "#models/definition.js";
import { signInInteractionId } from "#harness/interaction-facts.js";
import {
  attemptTelemetryOf,
  commitParkedStep,
  dispatchBackgroundCalls,
  withOwnOutputs,
  type HitlExecutionHandlers,
  type HumanDecisions,
  type HumanInputIntake,
  type ParkBatchInput,
  type ParkBatchStep,
  type SignInInterruptInput,
} from "#execution/core/hitl-handlers.js";
import {
  parkSession,
  stepSourceOf,
  type SessionStore,
  type StepRuntime,
} from "#execution/core/step-session.js";
import { SessionLimitDeclinedError, throwIfTurnAborted } from "#harness/turn-cancellation.js";
import type { HarnessStepInput, StepResult } from "#harness/types.js";
import { isObject } from "#shared/guards.js";
import { definedFields } from "#shared/objects.js";
import type { JsonObject } from "#shared/json.js";
import type { StepCatalog } from "#shared/step-catalog.js";
import type { RuntimeWorkflowTaskRequest } from "#shared/runtime-action-types.js";
import { hostOf } from "#context/core-host.js";
import type { LimitAsk } from "#harness/hitl/budget-request.js";
import {
  admitAnswers,
  approvalMemory,
  askApprovals,
  askRecheckedApprovals,
  checkResponders,
  clearQueuedInput,
  compactInput,
  dispatch,
  isEmptyInput,
  openDeferredApprovals,
  openLimit,
  queueInput,
  requestLimit,
  requireSignIn,
  resolveHumanIntake,
  responsePolicyRequestIds,
  settleApprovals,
  settleLimit,
  weighResponders,
  withdrawSignIns,
  withdrawUnavailable,
  withoutResponses,
  type ResolvedStepInput,
  type RunnableCall,
} from "#harness/hitl/index.js";
import { runApprovedCalls, signInReports } from "#execution/hitl/approved-calls.js";
import { SignInCompletedKey } from "#harness/authorization.js";
import {
  attachClientContext,
  preserveClientContext,
  readClientContext,
} from "#shared/client-context.js";

export { effectiveSessionUsage, enforceBudget } from "#execution/core/budget.js";
export {
  attemptTelemetryOf,
  withOwnOutputs,
  type HitlExecutionHandlers,
  type HumanDecisions,
  type HumanInputIntake,
} from "#execution/core/hitl-handlers.js";

const authorizationOf = (runtime: Pick<StepRuntime, "ctx" | "hostPorts">) =>
  runtime.hostPorts?.auth?.authorization ?? hostOf(runtime.ctx).auth?.authorization;

async function applyEndingSignIns(
  runtime: Pick<StepRuntime, "ctx" | "hostPorts">,
  store: SessionStore,
  transition: Transition,
  history?: readonly ModelMessage[],
): Promise<void> {
  await authorizationOf(runtime)?.settleEndingSignIns(
    runtime.ctx,
    store.session().sessionId,
    store.view().projection.view,
    transition.events,
  );
  await store.apply(transition, history);
}

async function parkForSignIn(
  runtime: StepRuntime,
  store: SessionStore,
  options: Omit<Parameters<typeof requireSignIn>[1], "waitOn">,
  history?: readonly ModelMessage[],
): Promise<StepResult> {
  await applyEndingSignIns(
    runtime,
    store,
    requireSignIn(store.view(), {
      ...options,
      waitOn: authorizationOf(runtime)?.stepSignInWaiter(runtime.ctx, store.session().sessionId),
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
  const completions = config.signInCompletions;
  if (completions?.challenges.length) {
    await store.apply(
      completeSignIn(store.view(), {
        completions: completions.challenges,
        declined: completions.declined,
      }),
    );
  }
  const weighed = await weighResponders(store.view(), {
    ctx,
    now: Date.now(),
    tools: () => toolsOf(runtime, store),
  });
  await store.apply(weighed);
  if (weighed.clientContext !== undefined) {
    await store.apply(queueInput(store.view(), attachClientContext({}, weighed.clientContext)));
  }
  if (weighed.unavailable.length > 0) {
    await store.apply(
      withdrawUnavailable(store.view(), {
        interactionIds: weighed.unavailable,
        searchable: (await toolsOf(runtime, store)).get(SEARCH_TOOL_NAME) !== undefined,
      }),
    );
  }
  if (weighed.challenges.length > 0) {
    return {
      kind: "stop",
      result: await parkForSignIn(runtime, store, {
        challenges: weighed.challenges,
        queued: input,
      }),
    };
  }
  const priorQueued = options.takeQueued ? store.view().turn.queued : undefined;
  const limit = openLimit(store.view());
  const intakeResult = resolveHumanIntake({
    hasOpenLimit: limit !== undefined,
    input,
    queued: priorQueued,
    typedAnswersAllowed: config.typedAnswers !== false,
    view: store.view(),
  });
  if (priorQueued !== undefined) await store.apply(clearQueuedInput(store.view()));
  const deliveredInput = intakeResult.rawInput ?? intakeResult.input;
  const typedMessage =
    "typedMessage" in intakeResult ? intakeResult.typedMessage : intakeResult.input?.message;
  const messaged =
    (deliveredInput?.message !== undefined && typedMessage !== undefined) ||
    intakeResult.displayMessage !== undefined;
  const steer = messaged && limit === undefined;
  const answered: ResolvedStepInput | undefined = steer
    ? await withdrawSteeredSignIns(runtime, store, intakeResult.input)
    : intakeResult.input;
  const check = checkResponders(store.view(), answered, Date.now(), ctx);
  const consumedMessage = answered?.messageConsumed === true;
  const answerOnly =
    input !== undefined &&
    !hasRunnableInput(input, consumedMessage) &&
    intakeResult.displayMessage === undefined;
  const incomingContext = readClientContext(input);
  const contextId = Object.keys(check.weigh)[0];
  const deferContext =
    answerOnly &&
    check.admit.length === 0 &&
    contextId !== undefined &&
    incomingContext !== undefined;
  const checked = deferContext
    ? {
        ...check,
        weigh: Object.fromEntries(
          Object.entries(check.weigh).map(([id, pending]) => [id, { ...pending, contextId }]),
        ),
      }
    : check;
  if (checked.admit.length > 0 && answered?.answers !== undefined) {
    const admittedIds = new Set(checked.admit);
    recordAnswerResponders(
      ctx,
      store.view().projection.view,
      answered.answers.filter((answer) => admittedIds.has(answer.responseId)),
      answered.auth ?? null,
    );
  }
  await store.apply(
    admitAnswers(store.view(), {
      check: checked,
      delivery: answered,
      ignoredDeliveryIds: intakeResult.ignoredDeliveryIds,
      ...(deferContext && { responderContext: { [contextId]: incomingContext } }),
    }),
  );
  if (contextId !== undefined) {
    const compacted = compactInput(withoutResponses(answered));
    await store.apply(
      queueInput(
        store.view(),
        deferContext ? preserveClientContext(compacted, priorQueued) : compacted,
      ),
    );
    return { kind: "stop", result: { outcome: { kind: "continue" }, session: store.session() } };
  }
  if (runtime.consumeDeferCallerSteeredClear() && !consumedMessage && messaged) {
    clearSteeredBy(runtime);
  }
  const droppedIncoming =
    answerOnly &&
    ((input.answers?.length ?? 0) > 0 || (consumedMessage && priorQueued?.message === undefined)) &&
    check.admit.length === 0;
  const remaining = withoutResponses(answered);
  return {
    consumedMessage,
    input: droppedIncoming ? withoutUnadmittedIncoming(remaining, input, priorQueued) : remaining,
    kind: "run",
    message: consumedMessage ? undefined : (intakeResult.displayMessage ?? deliveredInput?.message),
    opensTurn: droppedIncoming
      ? hasTurnInput(priorQueued)
      : hasTurnInput(deliveredInput) || hasTurnInput(answered),
    steer: steer && !consumedMessage,
  };
}

export async function settleHumanInput(
  runtime: StepRuntime,
  store: SessionStore,
  intake: Extract<HumanInputIntake, { readonly kind: "run" }>,
): Promise<HumanDecisions> {
  const limit = settleLimit(store.view());
  if (limit.events.length > 0) await store.apply(limit);
  if (store.view().turn.batches.length > 0) await toolsOf(runtime, store);
  const settled = settleApprovals(store.view(), {
    steer: intake.steer,
  });
  await store.apply(settled);
  const view = store.view();
  const approved = view.turn.batches.flatMap((batch) =>
    runnableCalls(view, batch).map((approval) => ({ approval, batch })),
  );
  if (callerApprovedSettled(runtime, approved)) {
    clearSteeredBy(runtime);
  }
  return {
    approved,
    limit: limit.limit,
    settledApprovals: settled.answered,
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
): Promise<StepResult | undefined> {
  if (approved.length === 0) return undefined;
  const byBatch = new Map<Batch, ApprovedCall[]>();
  for (const { approval, batch } of approved) {
    const list = byBatch.get(batch);
    if (list) list.push(approval);
    else byBatch.set(batch, [approval]);
  }
  const claimed = new Set<string>();
  const baseTools = await toolsOf(runtime, store);
  const { interactions } = store.view().projection.view;
  const groups = [...byBatch].map(([parked, approvals]) => ({
    approvals: approvals.map((call) => ({
      ...call,
      signIns: (call.signIns ?? []).filter((challenge) => {
        const key = signInAttemptKey(challenge);
        if (claimed.has(key) || interactions[signInInteractionId(challenge)]?.status !== "open") {
          return false;
        }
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
  const signIns = signInReports({ publish: store.publish, view: () => store.view() });
  runtime.ctx.setVirtualContext(SignInCompletedKey, signIns.completed(calls));
  const ran = await Promise.allSettled(
    groups.map(async ({ approvals, parked, tools }) => ({
      ...(await runApprovedCalls({
        abortSignal: runtime.config.abortSignal,
        allowTaskPromotion:
          parked.owner === undefined && runtime.hostPorts.host.backgroundTasks !== undefined,
        approvalMemory: approvalMemory(store.view()),
        approvals,
        beforeToolStart: async () => {
          await runtime.config.checkpoint?.(store.session());
        },
        continuations: runtime.config.continuations,
        ctx: runtime.ctx,
        event: parked.key,
        ...(parked.excludedTools !== undefined && { excludedTools: parked.excludedTools }),
        messages: store.session().history,
        publish: store.publish,
        responderOf: (a) => a.responder,
        signIns,
        telemetry: attemptTelemetryOf(runtime, store, approvals[0]!.call.callId),
        tools,
        view: () => store.view(),
      })),
      parked,
      tools,
    })),
  );
  runtime.ctx.delete(SignInCompletedKey);
  const fulfilled = ran.flatMap((g) => (g.status === "fulfilled" ? [g.value] : []));
  const allPromoted = fulfilled.flatMap((r) => r.promotedTasks);
  const rejected = ran.find((g) => g.status === "rejected");
  if (rejected?.status === "rejected") {
    await cancelPromotedTasks(allPromoted);
    throw rejected.reason;
  }
  const aborted = runtime.config.abortSignal?.aborted === true;
  if (aborted) await cancelPromotedTasks(allPromoted);
  type RunResult = (typeof fulfilled)[number];
  const tasks: RuntimeWorkflowTaskRequest[] = [];
  const continuations: RunResult["continuations"][number][] = [];
  const settled: RunResult["settled"][number][] = [];
  const asks: RunResult["approvals"][number][] = [];
  const authIds: string[] = [];
  const inlineSignIns: RunResult["signIns"][number][] = [];
  try {
    for (const run of fulfilled) {
      tasks.push(
        ...dispatchBackgroundCalls(runtime, store, {
          calls: run.workflow.map(({ callId: toolCallId, input, toolName }) => ({
            input,
            toolCallId,
            toolName,
          })),
          clearances: run.clearances,
          owner: run.parked.owner,
          promoted: aborted ? [] : run.promotedTasks,
          tools: run.tools,
          turnId: run.parked.key.turnId,
        }),
      );
      continuations.push(...run.continuations);
      settled.push(...run.settled);
      asks.push(...run.approvals);
      authIds.push(...responsePolicyRequestIds(run.tools, run.approvals));
      inlineSignIns.push(...run.signIns);
    }
  } catch (error) {
    if (!aborted) await cancelPromotedTasks(allPromoted);
    throw error;
  }
  if (tasks.length > 0) await store.apply(dispatch(store.view(), { tasks }));
  if (continuations.length > 0) await store.apply(saveContinuations(store.view(), continuations));
  await store.apply(settle(store.view(), { results: settled }, runtime.config.continuations));
  if (asks.length > 0) {
    await store.apply(
      askRecheckedApprovals(store.view(), {
        requests: asks,
        responseAuthRequiredRequestIds: authIds,
      }),
    );
  }
  throwIfTurnAborted(runtime.config.abortSignal);
  const signIn = resolveInlineAuthorizationInterrupt({ signIns: inlineSignIns });
  if (signIn === undefined) return undefined;
  const byCallId = new Map(calls.map((a) => [a.call.callId, a]));
  return parkForSignIn(
    runtime,
    store,
    {
      calls: signIn.calls.map((s) => {
        const approval = byCallId.get(s.call.callId);
        return approval === undefined ? s : { ...s, approval };
      }),
      challenges: signIn.challenges,
    },
    store.session().history,
  );
}

const stepTools = /*#__PURE__*/ new WeakMap<StepRuntime, Promise<StepCatalog>>();

function toolsOf(runtime: StepRuntime, store: SessionStore): Promise<StepCatalog> {
  let tools = stepTools.get(runtime);
  if (tools === undefined) {
    tools = stepCatalog(stepSourceOf(runtime, store));
    stepTools.set(runtime, tools);
    tools.catch(() => stepTools.delete(runtime));
  }
  return tools;
}

const STEERED_SIGN_IN_REASON = "Cancelled because a new message arrived.";

async function withdrawSteeredSignIns(
  runtime: StepRuntime,
  store: SessionStore,
  input: HarnessStepInput | undefined,
): Promise<HarnessStepInput | undefined> {
  const names = [
    ...new Set(
      store
        .view()
        .signIns.map((challenge) =>
          isModelSignInName(challenge.name)
            ? (challenge.challenge.displayName ?? challenge.name)
            : challenge.name,
        ),
    ),
  ];
  if (names.length === 0) return input;
  await applyEndingSignIns(
    runtime,
    store,
    withdrawSignIns(store.view(), STEERED_SIGN_IN_REASON, runtime.config.continuations),
  );
  return {
    ...input,
    context: [
      ...(input?.context ?? []),
      `Sign-in to ${names.join(", ")} was cancelled because the user sent a new message instead, and it won't be asked for again in this turn. If the new message still needs it, tell the user the action needs that access and that they can ask again to sign in.`,
    ],
  };
}

const hasTurnInput = (input: HarnessStepInput | undefined): boolean =>
  input !== undefined &&
  (input.message !== undefined ||
    (input.answers?.length ?? 0) > 0 ||
    (input.context?.length ?? 0) > 0);

const hasRunnableInput = (input: HarnessStepInput | undefined, consumed: boolean): boolean =>
  input !== undefined &&
  ((input.message !== undefined && !consumed) ||
    (input.context?.length ?? 0) > 0 ||
    (input.history?.length ?? 0) > 0 ||
    input.outputSchema !== undefined ||
    (input.runtimeActionResults?.length ?? 0) > 0);

function withoutUnadmittedIncoming(
  base: HarnessStepInput | undefined,
  incoming: HarnessStepInput,
  priorQueued: HarnessStepInput | undefined,
): HarnessStepInput | undefined {
  if (base === undefined) return undefined;
  const prior = new Set(priorQueued?.deliveries?.map(({ deliveryId }) => deliveryId));
  const drop = new Set(
    (incoming.deliveries ?? []).map(({ deliveryId }) => deliveryId).filter((id) => !prior.has(id)),
  );
  const deliveries = base.deliveries?.filter(({ deliveryId }) => !drop.has(deliveryId));
  const stripped = preserveClientContext(
    compactInput({ ...base, deliveries: deliveries?.length ? deliveries : undefined }),
    priorQueued,
  );
  return isEmptyInput(stripped) ? undefined : stripped;
}

function clearSteeredBy(runtime: Pick<StepRuntime, "ctx">): void {
  clearTurnSteeredBy(runtime.ctx);
  const cur = runtime.ctx.get(SessionKey);
  if (cur?.auth.steeredBy !== undefined) {
    runtime.ctx.setVirtualContext(
      SessionKey,
      Object.freeze({ ...cur, auth: { current: cur.auth.current, initiator: cur.auth.initiator } }),
    );
  }
}

function callerApprovedSettled(
  runtime: Pick<StepRuntime, "ctx">,
  approved: readonly RunnableCall[],
): boolean {
  const caller = currentRequester(runtime);
  if (caller === null) return false;
  return approved.some(({ approval, batch }) => {
    if (approval.interactionId === undefined) return false;
    const responder = approval.responder ?? batch.requester ?? null;
    return responder !== null && sameResponder(caller, responder);
  });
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
        const next = askApprovals(
          store.view(),
          definedFields({
            ...parked,
            requester: currentRequester(runtime),
            requests: asks,
            responseAuthRequiredRequestIds: responsePolicyRequestIds(step.tools, asks),
          }),
        );
        await store.apply(next, [...store.session().history, ...committedMessages(next)]);
      },
    }),
    skipDispatch: signIn !== undefined,
  });
  if (signIn === undefined) return parkedResult;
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
    calls: [
      ...signIn.calls,
      ...contCalls,
      ...(batch.workflowCalls ?? []).map(({ input, toolCallId, toolName }) =>
        toStopped(toolCallId, toolName, input),
      ),
    ],
  });
}

export function stopForSignIn(
  runtime: StepRuntime,
  store: SessionStore,
  signIn: SignInInterruptInput,
): Promise<StepResult> {
  return parkForSignIn(
    runtime,
    store,
    {
      calls: signIn.calls,
      challenges: signIn.challenges,
      requester: currentRequester(runtime),
    },
    store.session().history,
  );
}

export async function requestBudgetContinuation(
  runtime: StepRuntime,
  store: SessionStore,
  messages: readonly ModelMessage[],
  ask: LimitAsk,
): Promise<StepResult> {
  store.setSession(changeHistory(store.session(), { extend: messages }));
  if (openLimit(store.view())?.row.interactionId !== ask.interactionId) {
    await store.apply(requestLimit(store.view(), ask), store.session().history);
  }
  return parkSession(runtime, store);
}

export function humanInputContext(store: Pick<SessionStore, "view">): {
  readonly approvalMemory: ApprovalMemory;
} {
  return { approvalMemory: approvalMemory(store.view()) };
}

export const defaultHitlHandlers: HitlExecutionHandlers = {
  admitHumanInput: async (runtime, store, input, options) => {
    await store.apply(openDeferredApprovals(store.view()));
    return await admitHumanInput(runtime, store, input, options);
  },
  applyHumanDecisions,
  humanInputContext,
  parkBatch,
  requestBudgetContinuation,
  settleHumanInput,
  stopForSignIn,
};
