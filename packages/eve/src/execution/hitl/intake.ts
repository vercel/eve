import { sameResponder } from "#approval/requester-only.js";
import type { ApprovalMemory } from "#approval/evaluation.js";
import type { SessionAuthContext } from "#channel/types.js";
import { AuthKey, SessionKey, SteeredByKey } from "#context/keys.js";
import type { ModelMessage } from "ai";
import { approvedClearance, type Clearance } from "#harness/clearance.js";
import { committedMessages } from "#harness/session-machine/commit.js";
import { changeHistory } from "#harness/session-machine/history.js";
import { callRun, runTurn } from "#protocol/session-projection/selectors.js";
import { stepCatalog } from "#definitions/step.js";
import { SEARCH_TOOL_NAME } from "#protocol/catalog-tools.js";
import { DEFAULT_WORKFLOW_PROGRAM_MAX_SUBAGENTS } from "#execution/dynamic-workflow/schema.js";
import { coreHost, resolvedCoreHost, type BackgroundDispatch } from "#execution/core-host.js";
import { cancelPromotedTasks } from "#tools/task-handoff.js";
import { collectProgramWorkflowCalls } from "#execution/code-mode/program-calls.js";
import { isProgramTool, withOwnOutputs } from "#execution/tasks/tool-entry-point.js";
import { resolveInlineAuthorizationInterrupt } from "#harness/inline-tool-authorization.js";
import {
  newProgram,
  programAsContinuation,
  type ProgramRun,
} from "#execution/code-mode/programs.js";
import {
  completeSignIn,
  fail,
  runnableCalls,
  saveContinuations,
  settle,
} from "#harness/session-machine/transitions.js";
import {
  type ApprovalAsk,
  type ApprovedCall,
  type SessionView,
  type StepCoordinates,
  type SuspendedStep,
} from "#harness/session-machine/view.js";
import { SIGN_IN_DECLINED, signInAttemptKey } from "#harness/hitl/sign-ins.js";
import { isModelSignInName } from "#models/definition.js";
import { signInInteractionId } from "#harness/interaction-facts.js";
import {
  parkSession,
  stepSourceOf,
  type SessionStore,
  type StepRuntime,
} from "#execution/step-session.js";
import { SessionLimitDeclinedError, throwIfTurnAborted } from "#harness/turn-cancellation.js";
import type { HarnessToolLookup, HarnessStepInput, StepResult } from "#harness/types.js";
import type { StepCatalog } from "#execution/catalog/step-catalog.js";
import type { RuntimeWorkflowTaskRequest } from "#shared/action-types.js";
import {
  admitAnswers,
  approvalMemory,
  askApprovals,
  askRecheckedApprovals,
  checkResponders,
  checkSessionUsageLimit,
  clearQueuedInput,
  compactInput,
  DEFAULT_SESSION_USAGE_LIMIT,
  deliver,
  dispatch,
  isEmptyInput,
  openLimit,
  queueInput,
  requestLimit,
  requireSignIn,
  resolveTextInput,
  resolveTypedApproval,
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
import { getAuthorizationResults, SignInCompletedKey } from "#harness/authorization.js";
import { approvalAsk, publishDenial, type CallResult } from "#execution/tool-port/call-executor.js";
import { decideApproval } from "#harness/tools.js";
import { changedSinceOffered, changedToolMessage, failedCall } from "#harness/approval-outcome.js";
import { settleCall } from "#harness/session-machine/calls.js";
import {
  attachClientContext,
  omitClientContext,
  readClientContext,
} from "#internal/client-context.js";

async function applyEndingSignIns(
  ctx: StepRuntime["ctx"],
  store: SessionStore,
  transition: Parameters<SessionStore["apply"]>[0],
  history?: Parameters<SessionStore["apply"]>[1],
): Promise<void> {
  const host = coreHost().hitlExtras?.applyEndingSignIns;
  if (host !== undefined) {
    await host(ctx, store, transition as never, history);
    return;
  }
  await store.apply(transition, history);
}

function stepSignInWaiter(ctx: StepRuntime["ctx"], sessionId: string) {
  return coreHost().hitlExtras?.stepSignInWaiter(ctx, sessionId);
}

function dispatchCalls(
  store: SessionStore,
  input: BackgroundDispatch,
): readonly RuntimeWorkflowTaskRequest[] {
  const dispatched = resolvedCoreHost().backgroundTasks.dispatchCalls(store.session(), input);
  store.setSession(dispatched.session);
  return dispatched.requests;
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
  const completions = config.signInCompletions ?? [];
  if (completions.length > 0) {
    const declined = new Set(
      getAuthorizationResults().flatMap(({ attemptId, callback }) =>
        attemptId !== undefined && callback.params.error === SIGN_IN_DECLINED ? [attemptId] : [],
      ),
    );
    await store.apply(completeSignIn(store.view(), { completions, declined }));
  }
  const weighed = await weighResponders(store.view(), {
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
  const delivered = deliver(store.view(), input, { ...options, typedAnswers });
  if (delivered.takeQueued && store.view().turn.queued !== undefined) {
    await store.apply(clearQueuedInput(store.view()));
  }
  const typed = typedAnswers
    ? resolveTypedApproval(store.view(), delivered.input)
    : delivered.input;
  const limit = openLimit(store.view());
  const messaged =
    (delivered.input?.message !== undefined && typed?.message !== undefined) ||
    delivered.displayMessage !== undefined;
  const steer = messaged && limit === undefined;
  const steered = steer ? await withdrawSteeredSignIns(runtime, store, typed) : typed;

  const answered: ResolvedStepInput | undefined =
    limit === undefined || !typedAnswers
      ? steered
      : resolveTextInput(store.view().projection.view, steered);
  const check = checkResponders(store.view(), answered, Date.now());
  const consumedMessage = answered?.messageConsumed === true;
  const answerOnly =
    input !== undefined &&
    !hasRunnableInput(input, consumedMessage) &&
    delivered.displayMessage === undefined;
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
  await store.apply(
    admitAnswers(store.view(), {
      check: checked,
      delivery: answered,
      ignoredDeliveryIds: delivered.ignoredDeliveryIds,
      ...(deferContextToWeigh && { responderContext: { [contextId]: incomingContext } }),
    }),
  );
  if (Object.keys(checked.weigh).length > 0) {
    const queued = deferContextToWeigh
      ? attachClientContext(
          omitClientContext(compactInput(withoutResponses(answered))),
          readClientContext(priorQueued),
        )
      : compactInput(withoutResponses(answered));
    await store.apply(queueInput(store.view(), queued));
    return { kind: "stop", result: { next: runtime.runStep, session: store.session() } };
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
    message: consumedMessage ? undefined : (delivered.displayMessage ?? delivered.input?.message),
    opensTurn: hasTurnInput(delivered.input) || hasTurnInput(steered),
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
  if (store.view().turn.suspended.length > 0) await toolsOf(runtime, store);
  const settled = settleApprovals(store.view(), {
    steer: intake.steer,
  });
  await store.apply(settled);
  const view = store.view();
  const approved = [
    ...settled.approved,
    ...view.turn.suspended.flatMap((parked) =>
      runnableCalls(view, parked).map((approval) => ({ approval, step: parked })),
    ),
  ];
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
  loadTools: (runtime: StepRuntime, store: SessionStore) => Promise<HarnessToolLookup> = toolsOf,
): Promise<StepResult | undefined> {
  if (decided.limit?.granted === false) throw new SessionLimitDeclinedError();
  await store.apply(settle(store.view(), { results: [] }));
  return runApproved(runtime, store, decided.approved, loadTools);
}

async function runApproved(
  runtime: StepRuntime,
  store: SessionStore,
  approved: readonly RunnableCall[],
  loadTools: (runtime: StepRuntime, store: SessionStore) => Promise<HarnessToolLookup>,
): Promise<StepResult | undefined> {
  if (approved.length === 0) return undefined;
  const byStep = new Map<SuspendedStep, ApprovedCall[]>();
  for (const { approval, step: parked } of approved) {
    byStep.set(parked, [...(byStep.get(parked) ?? []), approval]);
  }
  const tasks: RuntimeWorkflowTaskRequest[] = [];
  const programs: ProgramRun[] = [];
  const denied: CallResult[] = [];
  const local: {
    allowTaskPromotion: boolean;
    approvals: ApprovedCall[];
    tools: HarnessToolLookup;
    turnId: string;
  }[] = [];
  const claimed = new Set<string>();
  const asks: ApprovalAsk[] = [];
  const responseAuth: string[] = [];
  for (const [parked, approvals] of byStep) {
    const asked = asks.length;
    const tools =
      parked.program === undefined
        ? await loadTools(runtime, store)
        : withOwnOutputs(await loadTools(runtime, store));
    const workflows = new Map<string, { approval: ApprovedCall; clearance: Clearance }>();
    for (const approval of approvals) {
      const tool = tools.get(approval.call.toolName);
      if (tool?.workflowId === undefined) continue;
      if (changedSinceOffered(approval.call, tool)) {
        const { callId, toolName } = approval.call;
        const failed = failedCall({ callId, message: changedToolMessage(toolName), toolName });
        await store.publish(settleCall(failed.result));
        denied.push({ part: failed.part });
        continue;
      }
      const recheck = await decideApproval(tool, {
        recheck: true,
        abortSignal: runtime.config.abortSignal,
        approvalMemory: approvalMemory(store.view()),
        callId: approval.call.callId,
        input: approval.call.input,
      });
      const approvedBy = approvedClearance(store.view().projection.view, approval.call.callId);
      if (recheck.awaitsPerson === true && approvedBy === undefined) {
        const { callId, input, toolName } = approval.call;
        asks.push(approvalAsk({ input, toolCallId: callId, toolName }, tool, recheck));
        continue;
      }
      if (recheck.denied) {
        denied.push(
          ...(
            await publishDenial(approval.call, {
              publish: store.publish,
              reason: recheck.reason,
            })
          ).settled,
        );
      } else {
        const clearance = approvedBy ?? recheck.clearance;
        if (clearance === undefined)
          throw new Error(`Approved call "${approval.call.callId}" has no clearance to dispatch.`);
        if (isProgramTool(tool)) {
          programs.push(
            newProgram(
              approval.call.callId,
              approval.call.toolName,
              approval.call.input,
              parked.event,
              tool.workflowProgram?.maxSubagents ?? DEFAULT_WORKFLOW_PROGRAM_MAX_SUBAGENTS,
            ),
          );
          continue;
        }
        workflows.set(approval.call.callId, { approval, clearance });
      }
    }
    responseAuth.push(...responsePolicyRequestIds(tools, asks.slice(asked)));
    local.push({
      allowTaskPromotion: parked.program === undefined,
      approvals: approvals
        .filter((approval) => tools.get(approval.call.toolName)?.workflowId === undefined)
        .map((approval) => reportingOnce(store.view(), approval, claimed)),
      tools,
      turnId: parked.event.turnId,
    });
    if (workflows.size === 0) continue;
    if (parked.program !== undefined) {
      tasks.push(
        ...collectProgramWorkflowCalls(
          [...workflows.values()].map(({ approval: { call }, clearance }) => ({
            callId: call.callId,
            clearance,
            input: call.input,
            toolName: call.toolName,
          })),
          tools,
        ),
      );
      continue;
    }
    tasks.push(
      ...dispatchCalls(store, {
        calls: [...workflows.values()].map(({ approval: { call } }) => ({
          input: call.input,
          toolCallId: call.callId,
          toolName: call.toolName,
        })),
        clearances: Object.fromEntries(
          [...workflows.entries()].map(([callId, { clearance }]) => [callId, clearance]),
        ),
        tools,
        turnId: parked.event.turnId,
      }),
    );
  }
  if (denied.length > 0) await store.apply(settle(store.view(), { results: denied }));
  if (tasks.length > 0) await store.apply(dispatch(store.view(), { tasks }));
  if (programs.length > 0)
    await store.apply(saveContinuations(store.view(), programs.map(programAsContinuation)));
  if (asks.length > 0) {
    await store.apply(
      askRecheckedApprovals(store.view(), {
        requests: asks,
        responseAuthRequiredRequestIds: responseAuth,
      }),
    );
  }

  const calls = local.flatMap(({ approvals }) => approvals);
  runtime.setFrameworkTools(
    new Set(
      local.flatMap(({ approvals, tools }) =>
        approvals
          .map((approval) => approval.call.toolName)
          .filter((name) => tools.get(name)?.frameworkTool === true),
      ),
    ),
  );
  if (calls.length === 0) return undefined;
  const signIns = signInReports({ publish: store.publish, view: () => store.view() });
  runtime.ctx.setVirtualContext(SignInCompletedKey, signIns.completed(calls));
  const groups = await Promise.allSettled(
    local.map(async ({ allowTaskPromotion, approvals, tools, turnId }) => {
      if (approvals.length === 0) {
        return { approvals: [], promotedTasks: [], settled: [], signIns: [], tools, turnId };
      }
      const view = store.view().projection.view;
      const call = view.calls[approvals[0]!.call.callId];
      const runId = call === undefined ? undefined : callRun(view, call);
      const run = runId === undefined ? undefined : view.runs[runId];
      const attempt =
        run?.attempt === undefined
          ? undefined
          : runtime.instrumentation?.prepareAttempt({
              runId: run.runId,
              attempt: run.attempt,
              stepIndex: run.step,
              turnId: runTurn(view, run.runId),
              isFrameworkTool: runtime.isFrameworkTool,
            });
      const result = await runApprovedCalls({
        abortSignal: runtime.config.abortSignal,
        allowTaskPromotion,
        approvalMemory: approvalMemory(store.view()),
        approvals,
        messages: store.session().history,
        publish: store.publish,
        responderOf: (approval) => approval.responder,
        telemetry: attempt?.telemetry,
        signIns,
        tools,
        view: () => store.view(),
      });
      return { ...result, tools, turnId };
    }),
  );
  runtime.ctx.delete(SignInCompletedKey);
  const fulfilled = groups.flatMap((group) => (group.status === "fulfilled" ? [group.value] : []));
  const allPromoted = fulfilled.flatMap((run) => run.promotedTasks);
  const rejectedGroup = groups.find((group) => group.status === "rejected");
  if (rejectedGroup?.status === "rejected") {
    await cancelPromotedTasks(allPromoted);
    throw rejectedGroup.reason;
  }
  if (runtime.config.abortSignal?.aborted === true) {
    await cancelPromotedTasks(allPromoted);
  } else {
    try {
      const promotedRequests: RuntimeWorkflowTaskRequest[] = [];
      for (const run of fulfilled) {
        if (run.promotedTasks.length === 0) continue;
        promotedRequests.push(
          ...dispatchCalls(store, {
            calls: [],
            clearances: {},
            promoted: run.promotedTasks,
            tools: run.tools,
            turnId: run.turnId,
          }),
        );
      }
      if (promotedRequests.length > 0) {
        await store.apply(dispatch(store.view(), { tasks: promotedRequests }));
      }
    } catch (error) {
      await cancelPromotedTasks(allPromoted);
      throw error;
    }
  }
  await store.apply(settle(store.view(), { results: fulfilled.flatMap((run) => run.settled) }));
  const localAsks = fulfilled.flatMap((run) => run.approvals);
  if (localAsks.length > 0) {
    await store.apply(
      askRecheckedApprovals(store.view(), {
        requests: localAsks,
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

const stepTools = new WeakMap<StepRuntime, Promise<StepCatalog>>();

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
    withdrawSignIns(store.view(), STEERED_SIGN_IN_REASON),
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
  return input.message !== undefined || (input.answers?.length ?? 0) > 0;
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
  const stripped = attachClientContext(
    omitClientContext(
      compactInput({
        ...base,
        deliveries: deliveries !== undefined && deliveries.length > 0 ? deliveries : undefined,
      }),
    ),
    readClientContext(priorQueued),
  );
  return isEmptyInput(stripped) ? undefined : stripped;
}

function clearSteeredBy(runtime: Pick<StepRuntime, "ctx">): void {
  runtime.ctx.delete(SteeredByKey);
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
  return approved.some(({ approval, step: parked }) => {
    if (approval.interactionId === undefined) return false;
    const responder = approval.responder ?? parked.requester ?? null;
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
    readonly program?: { readonly callId: string };
    readonly tools: HarnessToolLookup;
  },
): Promise<void> {
  const next = askApprovals(store.view(), {
    endsTurn: input.endsTurn,
    event: input.event,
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

type SignInInterrupt = NonNullable<ReturnType<typeof resolveInlineAuthorizationInterrupt>>;

export async function stopForSignIn(
  runtime: Pick<StepRuntime, "ctx" | "runStep">,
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
    usage: store.view().projection.view.usage.total,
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
  return { next: { done: true, output: "" }, session: store.session() };
}

export function humanInputContext(store: Pick<SessionStore, "view">): {
  readonly approvalMemory: ApprovalMemory;
} {
  return { approvalMemory: approvalMemory(store.view()) };
}
