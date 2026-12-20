import { sameResponder } from "#approval/requester-only.js";
import type { ApprovalMemory } from "#approval/evaluation.js";
import type { SessionAuthContext } from "#shared/session-types.js";
import { AuthKey, SessionKey } from "#context/keys.js";
import { recordAnswerResponders } from "#execution/core/core-step.js";
import { clearTurnSteeredBy } from "#context/turn-authority.js";
import type { ModelMessage } from "ai";
import { type Clearance } from "#harness/clearance.js";
import { committedMessages, type Transition } from "#harness/session-machine/commit.js";
import { changeHistory } from "#harness/session-machine/history.js";
import { callRun, runTurn } from "#protocol/session-projection/selectors.js";
import { stepCatalog } from "#definitions/harness/stack.js";
import { SEARCH_TOOL_NAME } from "#protocol/catalog-tools.js";
import type { CoordinationToolCall } from "#execution/tool-port/coordination.js";
import { cancelPromotedTasks } from "#harness/execute-tool.js";
import type { PromotedTaskCall } from "#harness/types.js";
import { resolveInlineAuthorizationInterrupt } from "#harness/inline-tool-authorization.js";
import type { ToolContinuation } from "#kernel/continuation.js";
import {
  completeSignIn,
  fail,
  runnableCalls,
  saveContinuations,
  settle,
  suspendStep,
} from "#harness/session-machine/transitions.js";
import {
  type ApprovalAsk,
  type ApprovedCall,
  type Batch,
  type SessionView,
  type StepCoordinates,
} from "#harness/session-machine/view.js";
import { signInAttemptKey } from "#harness/hitl/sign-ins.js";
import { isModelSignInName } from "#models/definition.js";
import { signInInteractionId } from "#harness/interaction-facts.js";
import {
  parkSession,
  stepSourceOf,
  type SessionStore,
  type StepRuntime,
} from "#execution/core/step-session.js";
import { SessionLimitDeclinedError, throwIfTurnAborted } from "#harness/turn-cancellation.js";
import type {
  BackgroundTaskDispatchInput,
  HarnessStepInput,
  HarnessToolLookup,
  StepResult,
} from "#harness/types.js";
import { isObject } from "#shared/guards.js";
import type { JsonObject } from "#shared/json.js";
import type { StepCatalog } from "#shared/step-catalog.js";
import type { RuntimeWorkflowTaskRequest } from "#shared/runtime-action-types.js";
import { coreHost } from "#context/core-host.js";
import {
  admitAnswers,
  approvalMemory,
  askApprovals,
  askRecheckedApprovals,
  checkResponders,
  checkSessionUsageLimit,
  DEFAULT_SESSION_USAGE_LIMIT,
  clearQueuedInput,
  compactInput,
  dispatch,
  isEmptyInput,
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
import type { ToolSignIn } from "#execution/tool-port/call-executor.js";
import {
  attachClientContext,
  preserveClientContext,
  readClientContext,
} from "#shared/client-context.js";

async function applyEndingSignIns(
  ctx: StepRuntime["ctx"],
  store: SessionStore,
  transition: Transition,
  history?: readonly ModelMessage[],
): Promise<void> {
  const authorization = coreHost().auth?.authorization;
  if (authorization !== undefined) {
    await authorization.settleEndingSignIns(
      ctx,
      store.session().sessionId,
      store.view().projection.view,
      transition.events,
    );
  }
  await store.apply(transition, history);
}

function stepSignInWaiter(ctx: StepRuntime["ctx"], sessionId: string) {
  return coreHost().auth?.authorization?.stepSignInWaiter(ctx, sessionId);
}

export type HumanInputIntake =
  | { readonly kind: "stop"; readonly result: StepResult }
  | {
      readonly kind: "run";
      readonly input: HarnessStepInput | undefined;
      readonly message?: HarnessStepInput["message"];
      readonly consumedMessage: boolean;
      readonly opensTurn: boolean;
      readonly steer: boolean;
    };

export async function admitHumanInput(
  runtime: StepRuntime,
  store: SessionStore,
  input: HarnessStepInput | undefined,
  options: { readonly takeQueued: boolean },
): Promise<HumanInputIntake> {
  const { config } = runtime;
  const completions = config.signInCompletions;
  if (completions !== undefined && completions.challenges.length > 0) {
    await store.apply(
      completeSignIn(store.view(), {
        completions: completions.challenges,
        declined: completions.declined,
      }),
    );
  }
  const weighed = await weighResponders(store.view(), {
    ctx: runtime.ctx,
    now: Date.now(),
    tools: () => toolsOf(runtime, store),
  });
  await store.apply(weighed);
  if (weighed.clientContext !== undefined) {
    await store.apply(queueInput(store.view(), attachClientContext({}, weighed.clientContext)));
  }
  if (weighed.unavailable.length > 0) {
    const searchable = (await toolsOf(runtime, store)).get(SEARCH_TOOL_NAME) !== undefined;
    await store.apply(
      withdrawUnavailable(store.view(), {
        interactionIds: weighed.unavailable,
        searchable,
      }),
    );
  }
  if (weighed.challenges.length > 0) {
    await applyEndingSignIns(
      runtime.ctx,
      store,
      requireSignIn(store.view(), {
        challenges: weighed.challenges,
        waitOn: stepSignInWaiter(runtime.ctx, store.session().sessionId),
        queued: input,
      }),
    );
    return { kind: "stop", result: await parkSession(runtime, store) };
  }
  const typedAnswers = config.typedAnswers !== false;
  const priorQueued = options.takeQueued ? store.view().turn.queued : undefined;
  const limit = openLimit(store.view());
  const intakeResult = resolveHumanIntake({
    hasOpenLimit: limit !== undefined,
    input,
    queued: priorQueued,
    typedAnswersAllowed: typedAnswers,
    view: store.view(),
  });
  if (options.takeQueued && store.view().turn.queued !== undefined) {
    await store.apply(clearQueuedInput(store.view()));
  }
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
  const check = checkResponders(store.view(), answered, Date.now(), runtime.ctx);
  const consumedMessage = answered?.messageConsumed === true;
  const answerOnly =
    input !== undefined &&
    !hasRunnableInput(input, consumedMessage) &&
    intakeResult.displayMessage === undefined;
  const incomingContext = readClientContext(input);
  const weighIds = Object.keys(check.weigh);
  const contextId = weighIds[0];
  const deferContextToWeigh =
    answerOnly &&
    check.admit.length === 0 &&
    contextId !== undefined &&
    incomingContext !== undefined;
  const checked = deferContextToWeigh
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
      runtime.ctx,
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
      ...(deferContextToWeigh && { responderContext: { [contextId]: incomingContext } }),
    }),
  );
  if (Object.keys(checked.weigh).length > 0) {
    const queued = deferContextToWeigh
      ? preserveClientContext(compactInput(withoutResponses(answered)), priorQueued)
      : compactInput(withoutResponses(answered));
    await store.apply(queueInput(store.view(), queued));
    return { kind: "stop", result: { outcome: { kind: "continue" }, session: store.session() } };
  }
  if (runtime.consumeDeferCallerSteeredClear()) {
    if (!consumedMessage && messaged) clearSteeredBy(runtime);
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

export interface HumanDecisions {
  readonly limit?: { readonly granted: boolean };
  readonly approved: readonly RunnableCall[];
  readonly settledApprovals: boolean;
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
    byBatch.set(batch, [...(byBatch.get(batch) ?? []), approval]);
  }
  const claimed = new Set<string>();
  const baseTools = await toolsOf(runtime, store);
  const groups = [...byBatch].map(([parked, approvals]) => ({
    approvals: approvals.map((approval) => reportingOnce(store.view(), approval, claimed)),
    parked,
    tools: parked.owner === undefined ? baseTools : withOwnOutputs(baseTools),
  }));
  const calls = groups.flatMap(({ approvals }) => approvals);
  runtime.setFrameworkTools(
    new Set(
      groups.flatMap(({ approvals, tools }) =>
        approvals
          .map((approval) => approval.call.toolName)
          .filter((name) => tools.get(name)?.frameworkTool === true),
      ),
    ),
  );
  const signIns = signInReports({ publish: store.publish, view: () => store.view() });
  runtime.ctx.setVirtualContext(SignInCompletedKey, signIns.completed(calls));
  const ran = await Promise.allSettled(
    groups.map(async ({ approvals, parked, tools }) => {
      const result = await runApprovedCalls({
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
        responderOf: (approval) => approval.responder,
        telemetry: attemptTelemetryOf(runtime, store, approvals[0]!.call.callId),
        signIns,
        tools,
        view: () => store.view(),
      });
      return { ...result, parked, tools };
    }),
  );
  runtime.ctx.delete(SignInCompletedKey);
  const fulfilled = ran.flatMap((group) => (group.status === "fulfilled" ? [group.value] : []));
  const allPromoted = fulfilled.flatMap((run) => run.promotedTasks);
  const rejectedGroup = ran.find((group) => group.status === "rejected");
  if (rejectedGroup?.status === "rejected") {
    await cancelPromotedTasks(allPromoted);
    throw rejectedGroup.reason;
  }
  const aborted = runtime.config.abortSignal?.aborted === true;
  if (aborted) await cancelPromotedTasks(allPromoted);
  const tasks: RuntimeWorkflowTaskRequest[] = [];
  try {
    for (const run of fulfilled) {
      tasks.push(
        ...dispatchCalls(runtime, store, {
          calls: run.workflow.map(({ callId, input, toolName }) => ({
            input,
            toolCallId: callId,
            toolName,
          })),
          clearances: run.clearances,
          owner: run.parked.owner,
          promoted: aborted ? [] : run.promotedTasks,
          tools: run.tools,
          turnId: run.parked.key.turnId,
        }),
      );
    }
  } catch (error) {
    if (!aborted) await cancelPromotedTasks(allPromoted);
    throw error;
  }
  if (tasks.length > 0) await store.apply(dispatch(store.view(), { tasks }));
  const continuations = fulfilled.flatMap((run) => run.continuations);
  if (continuations.length > 0) await store.apply(saveContinuations(store.view(), continuations));
  await store.apply(
    settle(
      store.view(),
      { results: fulfilled.flatMap((run) => run.settled) },
      runtime.config.continuations,
    ),
  );
  const asks = fulfilled.flatMap((run) => run.approvals);
  if (asks.length > 0) {
    await store.apply(
      askRecheckedApprovals(store.view(), {
        requests: asks,
        responseAuthRequiredRequestIds: fulfilled.flatMap((run) =>
          responsePolicyRequestIds(run.tools, run.approvals),
        ),
      }),
    );
  }
  throwIfTurnAborted(runtime.config.abortSignal);
  const signIn = resolveInlineAuthorizationInterrupt({
    signIns: fulfilled.flatMap((run) => run.signIns),
  });
  if (signIn === undefined) return undefined;
  const byCallId = new Map(calls.map((approval) => [approval.call.callId, approval]));
  await applyEndingSignIns(
    runtime.ctx,
    store,
    requireSignIn(store.view(), {
      calls: signIn.calls.map((stopped) => {
        const approval = byCallId.get(stopped.call.callId);
        return approval === undefined ? stopped : { ...stopped, approval };
      }),
      challenges: signIn.challenges,
      waitOn: stepSignInWaiter(runtime.ctx, store.session().sessionId),
    }),
    store.session().history,
  );
  return parkSession(runtime, store);
}

export function attemptTelemetryOf(runtime: StepRuntime, store: SessionStore, callId: string) {
  const view = store.view().projection.view;
  const call = view.calls[callId];
  const run = call === undefined ? undefined : view.runs[callRun(view, call) ?? ""];
  return run?.attempt === undefined
    ? undefined
    : runtime.instrumentation?.prepareAttempt({
        attempt: run.attempt,
        isFrameworkTool: runtime.isFrameworkTool,
        runId: run.runId,
        stepIndex: run.step,
        turnId: runTurn(view, run.runId),
      }).telemetry;
}

export function withOwnOutputs(tools: HarnessToolLookup): HarnessToolLookup {
  return {
    get: (name) => {
      const def = tools.get(name);
      if (def?.toModelOutput === undefined) return def;
      const { toModelOutput: _projection, ...own } = def;
      return own;
    },
  };
}

function dispatchCalls(
  runtime: StepRuntime,
  store: SessionStore,
  input: BackgroundTaskDispatchInput,
): readonly RuntimeWorkflowTaskRequest[] {
  const port = runtime.hostPorts.host.backgroundTasks;
  if (port === undefined) return [];
  const dispatched = port.dispatch(store.session(), input);
  store.setSession(dispatched.session);
  return dispatched.requests;
}

function reportingOnce(view: SessionView, call: ApprovedCall, claimed: Set<string>): ApprovedCall {
  const { interactions } = view.projection.view;
  const signIns = (call.signIns ?? []).filter((challenge) => {
    const key = signInAttemptKey(challenge);
    const open = interactions[signInInteractionId(challenge)]?.status === "open";
    if (claimed.has(key) || !open) return false;
    claimed.add(key);
    return true;
  });
  return { ...call, signIns };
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
    runtime.ctx,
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

function hasTurnInput(input: HarnessStepInput | undefined): boolean {
  if (input === undefined) return false;
  return (
    input.message !== undefined ||
    (input.answers?.length ?? 0) > 0 ||
    (input.context?.length ?? 0) > 0
  );
}

function hasRunnableInput(input: HarnessStepInput | undefined, consumedMessage: boolean): boolean {
  if (input === undefined) return false;
  return (
    (input.message !== undefined && !consumedMessage) ||
    (input.context?.length ?? 0) > 0 ||
    (input.history?.length ?? 0) > 0 ||
    input.outputSchema !== undefined ||
    (input.runtimeActionResults?.length ?? 0) > 0
  );
}

function withoutUnadmittedIncoming(
  base: HarnessStepInput | undefined,
  incoming: HarnessStepInput,
  priorQueued: HarnessStepInput | undefined,
): HarnessStepInput | undefined {
  if (base === undefined) return undefined;
  const priorDeliveries = new Set(priorQueued?.deliveries?.map(({ deliveryId }) => deliveryId));
  const incomingDeliveries = new Set(
    (incoming.deliveries ?? [])
      .map(({ deliveryId }) => deliveryId)
      .filter((deliveryId) => !priorDeliveries.has(deliveryId)),
  );
  const deliveries = base.deliveries?.filter(
    ({ deliveryId }) => !incomingDeliveries.has(deliveryId),
  );
  const stripped = preserveClientContext(
    compactInput({
      ...base,
      deliveries: deliveries !== undefined && deliveries.length > 0 ? deliveries : undefined,
    }),
    priorQueued,
  );
  return isEmptyInput(stripped) ? undefined : stripped;
}

function clearSteeredBy(runtime: Pick<StepRuntime, "ctx">): void {
  clearTurnSteeredBy(runtime.ctx);
  const current = runtime.ctx.get(SessionKey);
  if (current !== undefined && current.auth.steeredBy !== undefined) {
    runtime.ctx.setVirtualContext(
      SessionKey,
      Object.freeze({
        ...current,
        auth: { current: current.auth.current, initiator: current.auth.initiator },
      }),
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

export async function askStepApprovals(
  runtime: Pick<StepRuntime, "ctx">,
  store: SessionStore,
  input: {
    readonly event: StepCoordinates;
    readonly messages: readonly ModelMessage[];
    readonly requests: readonly ApprovalAsk[];
    readonly tasks: readonly RuntimeWorkflowTaskRequest[];
    readonly endsTurn?: true;
    readonly excludedTools?: readonly string[];
    readonly program?: { readonly callId: string };
    readonly tools: HarnessToolLookup;
  },
): Promise<void> {
  const next = askApprovals(store.view(), {
    endsTurn: input.endsTurn,
    event: input.event,
    ...(input.excludedTools !== undefined && { excludedTools: input.excludedTools }),
    messages: input.messages,
    program: input.program,
    requests: input.requests,
    requester: currentRequester(runtime),
    responseAuthRequiredRequestIds: responsePolicyRequestIds(input.tools, input.requests),
    tasks: input.tasks,
  });
  const { history } = store.session();
  await store.apply(next, [...history, ...committedMessages(next)]);
}

export async function parkBatch(
  runtime: StepRuntime,
  store: SessionStore,
  step: {
    readonly event: StepCoordinates;
    readonly messages: readonly ModelMessage[];
    readonly tools: HarnessToolLookup;
    readonly endsTurn?: true;
    readonly excludedTools?: readonly string[];
    readonly extendHistory?: readonly ModelMessage[];
    readonly program?: { readonly callId: string };
  },
  batch: {
    readonly asks?: readonly ApprovalAsk[];
    readonly clearances?: Readonly<Record<string, Clearance>>;
    readonly continuations?: readonly ToolContinuation[];
    readonly promoted?: readonly PromotedTaskCall[];
    readonly signIns?: readonly ToolSignIn[];
    readonly workflowCalls?: readonly CoordinationToolCall[];
  },
): Promise<StepResult> {
  const calls = batch.workflowCalls ?? [];
  const asks = batch.asks ?? [];
  const signIn = resolveInlineAuthorizationInterrupt({ signIns: batch.signIns ?? [] });
  const continuations = signIn === undefined ? (batch.continuations ?? []) : [];
  const tasks =
    signIn === undefined
      ? dispatchCalls(runtime, store, {
          calls,
          clearances: batch.clearances ?? {},
          ...(step.program !== undefined && { owner: step.program.callId }),
          promoted: batch.promoted,
          tools: step.tools,
          turnId: step.event.turnId,
        })
      : batch.promoted !== undefined && batch.promoted.length > 0
        ? dispatchCalls(runtime, store, {
            calls: [],
            clearances: {},
            ...(step.program !== undefined && { owner: step.program.callId }),
            promoted: batch.promoted,
            tools: step.tools,
            turnId: step.event.turnId,
          })
        : [];
  if (step.extendHistory !== undefined) {
    store.setSession(changeHistory(store.session(), { extend: step.extendHistory }));
  }
  const parked = {
    ...(step.endsTurn === true && { endsTurn: true as const }),
    ...(step.excludedTools !== undefined && { excludedTools: step.excludedTools }),
    ...(step.program !== undefined && { program: step.program }),
    event: step.event,
    messages: step.messages,
    tasks,
  };
  await (asks.length > 0
    ? askStepApprovals(runtime, store, { ...parked, requests: asks, tools: step.tools })
    : store.apply(suspendStep(store.view(), parked)));
  if (continuations.length > 0) {
    await store.apply(saveContinuations(store.view(), continuations));
  }
  if (signIn !== undefined) {
    const enrolled = new Set(signIn.calls.map((c) => c.call.callId));
    const connections = signIn.challenges.map((c) => c.name);
    const contIds = new Set((batch.continuations ?? []).map((c) => c.callId));
    const toStopped = (callId: string, toolName: string, input: unknown) => {
      const version = step.tools.get(toolName)?.version;
      return {
        call: {
          callId,
          input: isObject(input) ? (input as JsonObject) : {},
          toolName,
          ...(version !== undefined && { version }),
        },
        connections,
      };
    };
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
        ...calls.map(({ input, toolCallId, toolName }) => toStopped(toolCallId, toolName, input)),
      ],
    });
  }
  return parkSession(runtime, store);
}

type SignInInterrupt = NonNullable<ReturnType<typeof resolveInlineAuthorizationInterrupt>>;

export async function stopForSignIn(
  runtime: StepRuntime,
  store: SessionStore,
  signIn: Pick<SignInInterrupt, "challenges"> & Partial<Pick<SignInInterrupt, "calls">>,
): Promise<StepResult> {
  await applyEndingSignIns(
    runtime.ctx,
    store,
    requireSignIn(store.view(), {
      calls: signIn.calls,
      challenges: signIn.challenges,
      waitOn: stepSignInWaiter(runtime.ctx, store.session().sessionId),
      requester: currentRequester(runtime),
    }),
    store.session().history,
  );
  return parkSession(runtime, store);
}

export async function effectiveSessionUsage(
  runtime: StepRuntime,
  store: SessionStore,
): Promise<ReturnType<typeof store.view>["projection"]["view"]["usage"]["total"]> {
  const base = store.view().projection.view.usage.total;
  const extra = await runtime.config.externalUsage?.(store.session().sessionId);
  if (extra === undefined) return base;
  const costUsd =
    base.costUsd !== undefined || extra.costUsd !== undefined
      ? (base.costUsd ?? 0) + (extra.costUsd ?? 0)
      : undefined;
  return {
    cacheReadTokens: base.cacheReadTokens + extra.cacheReadTokens,
    cacheWriteTokens: base.cacheWriteTokens + extra.cacheWriteTokens,
    ...(costUsd !== undefined && { costUsd }),
    inputTokens: base.inputTokens + extra.inputTokens,
    outputTokens: base.outputTokens + extra.outputTokens,
  };
}

export async function enforceBudget(
  runtime: StepRuntime,
  store: SessionStore,
  messages: readonly ModelMessage[],
): Promise<StepResult | undefined> {
  const limit = checkSessionUsageLimit({
    canAsk: runtime.emit !== undefined && runtime.config.capabilities?.requestInput === true,
    limit: runtime.config.sessionUsageLimit ?? DEFAULT_SESSION_USAGE_LIMIT,
    session: store.session(),
    turnSequence: store.position().sequence,
    usage: await effectiveSessionUsage(runtime, store),
    window: store.view().projection.usageWindow,
  });
  if (limit.kind === "within") return undefined;
  if (limit.kind === "ask") {
    store.setSession(changeHistory(store.session(), { extend: messages }));
    if (openLimit(store.view())?.row.interactionId !== limit.ask.interactionId)
      await store.apply(requestLimit(store.view(), limit.ask), store.session().history);
    return parkSession(runtime, store);
  }
  await store.apply(
    fail(store.view(), {
      code: limit.code,
      details: limit.details,
      message: limit.message,
      terminal: true,
    }),
  );
  return { outcome: { kind: "ended", output: "" }, session: store.session() };
}

export function humanInputContext(store: Pick<SessionStore, "view">): {
  readonly approvalMemory: ApprovalMemory;
} {
  return { approvalMemory: approvalMemory(store.view()) };
}
