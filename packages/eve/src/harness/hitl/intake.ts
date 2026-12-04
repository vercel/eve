import { sameResponder } from "#approval/requester-only.js";
import { AuthKey, DeferCallerSteeredClearKey, SessionKey, SteeredByKey } from "#context/keys.js";
import { approvedClearance, type Clearance } from "#harness/clearance.js";
import { transition } from "#harness/session-machine/commit.js";
import { callRun, runTurn } from "#protocol/session-projection/selectors.js";
import { SEARCH_TOOL_NAME } from "#protocol/catalog-tools.js";
import { DEFAULT_WORKFLOW_PROGRAM_MAX_SUBAGENTS } from "#execution/dynamic-workflow/schema.js";
import { collectPromotedTasks, collectWorkflowCalls } from "#execution/tool-port/coordination.js";
import { cancelPromotedTasks } from "#tools/task-handoff.js";
import {
  collectProgramWorkflowCalls,
  isProgramTool,
  withOwnOutputs,
} from "#execution/code-mode/program-calls.js";
import { resolveInlineAuthorizationInterrupt } from "#harness/inline-tool-authorization.js";
import { newProgram, savePrograms, type ProgramRun } from "#harness/session-machine/programs.js";
import { completeSignIn, runnableCalls, settle } from "#harness/session-machine/transitions.js";
import {
  type ApprovalAsk,
  type ApprovedCall,
  type SessionView,
  type SuspendedStep,
} from "#harness/session-machine/view.js";
import { SIGN_IN_DECLINED, signInAttemptKey } from "#harness/hitl/sign-ins.js";
import { isModelSignInName } from "#models/definition.js";
import { signInInteractionId } from "#harness/interaction-facts.js";
import type { Step } from "#harness/step/context.js";
import { park } from "#harness/step/park.js";
import { SessionLimitDeclinedError, throwIfTurnAborted } from "#harness/turn-cancellation.js";
import type { HarnessToolLookup, HarnessStepInput, StepResult } from "#harness/types.js";
import type { StepCatalog } from "#execution/catalog/step-catalog.js";
import type { RuntimeWorkflowTaskRequest } from "#shared/action-types.js";
import type { Transition } from "#harness/session-machine/commit.js";
import type { ModelMessage } from "ai";
import {
  admitAnswers,
  askRecheckedApprovals,
  dispatch,
  approvalMemory,
  openLimit,
  queueInput,
  requireSignIn,
  responsePolicyRequestIds,
  type RunnableCall,
  settleApprovals,
  settleLimit,
  withdrawSignIns,
  withdrawUnavailable,
} from "./approvals.js";
import { runApprovedCalls, signInReports } from "./approved-calls.js";
import { getAuthorizationResults, SignInCompletedKey } from "#harness/authorization.js";
import { approvalAsk, publishDenial, type CallResult } from "#harness/call-outcomes.js";
import { checkResponders, weighResponders } from "./responders.js";
import {
  compactInput,
  deliver,
  isEmptyInput,
  resolveTextInput,
  resolveTypedApproval,
  type ResolvedStepInput,
  withoutResponses,
} from "./delivery.js";
import { decideApproval } from "#harness/tools.js";
import { changedSinceOffered, changedToolMessage, failedCall } from "#harness/approval-outcome.js";
import { settleCall } from "#harness/session-machine/calls.js";
import {
  attachClientContext,
  omitClientContext,
  readClientContext,
} from "#internal/client-context.js";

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

async function applyWithSignInNotice(
  step: Step,
  change: Transition,
  messages?: readonly ModelMessage[],
): Promise<void> {
  await step.hitl.notifyEndedSignIns(step, change);
  await step.apply(change, messages);
}

export async function admitHumanInput(
  step: Step,
  input: HarnessStepInput | undefined,
  options: { readonly takeQueued: boolean },
): Promise<HumanInputIntake> {
  const { config } = step;
  const completions = config.signInCompletions ?? [];
  if (completions.length > 0) {
    const declined = new Set(
      getAuthorizationResults().flatMap(({ attemptId, callback }) =>
        attemptId !== undefined && callback.params.error === SIGN_IN_DECLINED ? [attemptId] : [],
      ),
    );
    await step.apply(completeSignIn(step.view(), { completions, declined }));
  }
  const weighed = await weighResponders(step.view(), {
    now: Date.now(),
    tools: () => toolsOf(step),
    weighResponder: step.hitl.weighResponder,
  });
  await step.apply(weighed);
  if (weighed.clientContext !== undefined) {
    await step.apply(queueInput(step.view(), attachClientContext({}, weighed.clientContext)));
  }
  if (weighed.unavailable.length > 0) {
    const searchable = (await toolsOf(step)).get(SEARCH_TOOL_NAME) !== undefined;
    await step.apply(
      withdrawUnavailable(step.view(), {
        interactionIds: weighed.unavailable,
        searchable,
      }),
    );
  }
  if (weighed.challenges.length > 0) {
    await applyWithSignInNotice(
      step,
      requireSignIn(step.view(), {
        challenges: weighed.challenges,
        callsBack: step.hitl.callsBackFor(step),
        queued: input,
      }),
    );
    return { kind: "stop", result: await park(step) };
  }
  const typedAnswers = config.typedAnswers !== false;
  const priorQueued = options.takeQueued ? step.view().turn.queued : undefined;
  const delivered = deliver(step.view(), input, {
    ...options,
    answerFromText: step.hitl.answerFromText,
    typedAnswers,
  });
  if (delivered.takeQueued && step.view().turn.queued !== undefined) {
    await step.apply(transition({ events: [], turn: { ...step.view().turn, queued: undefined } }));
  }
  const typed = typedAnswers
    ? resolveTypedApproval(step.view(), delivered.input, step.hitl.answerFromText)
    : delivered.input;
  const limit = openLimit(step.view());
  const messaged =
    (delivered.input?.message !== undefined && typed?.message !== undefined) ||
    delivered.displayMessage !== undefined;
  const steer = messaged && limit === undefined;
  const steered = steer ? await withdrawSteeredSignIns(step, typed) : typed;

  const answered: ResolvedStepInput | undefined =
    limit === undefined || !typedAnswers
      ? steered
      : resolveTextInput(step.view().projection.view, steered, step.hitl.answerFromText);
  const check = checkResponders(step.view(), answered, Date.now());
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
  await step.apply(
    admitAnswers(step.view(), {
      check: checked,
      delivery: answered,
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
    await step.apply(queueInput(step.view(), queued));
    return { kind: "stop", result: { next: step.runStep, session: step.session } };
  }
  if (step.ctx.get(DeferCallerSteeredClearKey) === true) {
    step.ctx.delete(DeferCallerSteeredClearKey);
    if (!consumedMessage && messaged) clearSteeredBy(step);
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
  step: Step,
  intake: Extract<HumanInputIntake, { readonly kind: "run" }>,
): Promise<HumanDecisions> {
  const limit = settleLimit(step.view());
  if (limit.events.length > 0) await step.apply(limit);
  if (step.view().turn.suspended.length > 0) await toolsOf(step);
  const settled = settleApprovals(step.view(), {
    steer: intake.steer,
  });
  await step.apply(settled);
  const view = step.view();
  const approved = [
    ...settled.approved,
    ...view.turn.suspended.flatMap((parked) =>
      runnableCalls(view, parked).map((approval) => ({ approval, step: parked })),
    ),
  ];
  if (callerApprovedSettled(step, approved)) {
    clearSteeredBy(step);
  }
  return {
    approved,
    limit: limit.limit,
    settledApprovals: settled.answered,
  };
}

export async function applyHumanDecisions(
  step: Step,
  decided: HumanDecisions,
): Promise<StepResult | undefined> {
  if (decided.limit?.granted === false) throw new SessionLimitDeclinedError();
  await step.apply(settle(step.view(), { results: [] }));
  return runApproved(step, decided.approved);
}

async function runApproved(
  step: Step,
  approved: readonly RunnableCall[],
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
      parked.program === undefined ? await toolsOf(step) : withOwnOutputs(await toolsOf(step));
    const workflows = new Map<string, { approval: ApprovedCall; clearance: Clearance }>();
    for (const approval of approvals) {
      const tool = tools.get(approval.call.toolName);
      if (tool?.workflowId === undefined) continue;
      if (changedSinceOffered(approval.call, tool)) {
        const { callId, toolName } = approval.call;
        const failed = failedCall({ callId, message: changedToolMessage(toolName), toolName });
        await step.publish(settleCall(failed.result));
        denied.push({ part: failed.part });
        continue;
      }
      const recheck = await decideApproval(tool, {
        recheck: true,
        abortSignal: step.config.abortSignal,
        approvalMemory: approvalMemory(step.view()),
        callId: approval.call.callId,
        input: approval.call.input,
      });
      const approvedBy = approvedClearance(step.view().projection.view, approval.call.callId);
      if (recheck.awaitsPerson === true && approvedBy === undefined) {
        const { callId, input, toolName } = approval.call;
        asks.push(approvalAsk({ input, toolCallId: callId, toolName }, tool, recheck));
        continue;
      }
      if (recheck.denied) {
        denied.push(
          ...(
            await publishDenial(approval.call, {
              publish: step.publish,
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
        .map((approval) => reportingOnce(step.view(), approval, claimed)),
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
    const dispatched = collectWorkflowCalls({
      clearances: Object.fromEntries(
        [...workflows.entries()].map(([callId, { clearance }]) => [callId, clearance]),
      ),
      session: step.session,
      toolCalls: [...workflows.values()].map(({ approval: { call } }) => ({
        input: call.input,
        toolCallId: call.callId,
        toolName: call.toolName,
      })),
      tools,
      turnId: parked.event.turnId,
    });
    step.session = dispatched.session;
    tasks.push(...dispatched.workflowRequests);
  }
  if (denied.length > 0) await step.apply(settle(step.view(), { results: denied }));
  if (tasks.length > 0) await step.apply(dispatch(step.view(), { tasks }));
  if (programs.length > 0) await step.apply(savePrograms(step.view(), programs));
  if (asks.length > 0) {
    await step.apply(
      askRecheckedApprovals(step.view(), {
        requests: asks,
        responseAuthRequiredRequestIds: responseAuth,
      }),
    );
  }

  const calls = local.flatMap(({ approvals }) => approvals);
  step.frameworkToolNames = new Set(
    local.flatMap(({ approvals, tools }) =>
      approvals
        .map((approval) => approval.call.toolName)
        .filter((name) => tools.get(name)?.frameworkTool === true),
    ),
  );
  if (calls.length === 0) return undefined;
  const signIns = signInReports({ publish: step.publish, view: () => step.view() });
  step.ctx.setVirtualContext(SignInCompletedKey, signIns.completed(calls));
  const groups = await Promise.allSettled(
    local.map(async ({ allowTaskPromotion, approvals, tools, turnId }) => {
      if (approvals.length === 0) {
        return { approvals: [], promotedTasks: [], settled: [], signIns: [], tools, turnId };
      }
      const view = step.view().projection.view;
      const call = view.calls[approvals[0]!.call.callId];
      const runId = call === undefined ? undefined : callRun(view, call);
      const run = runId === undefined ? undefined : view.runs[runId];
      const attempt =
        run?.attempt === undefined
          ? undefined
          : step.instrumentation?.prepareAttempt({
              runId: run.runId,
              attempt: run.attempt,
              stepIndex: run.step,
              turnId: runTurn(view, run.runId),
              isFrameworkTool: (name) => step.frameworkToolNames.has(name),
            });
      const result = await runApprovedCalls({
        abortSignal: step.config.abortSignal,
        allowTaskPromotion,
        approvalMemory: approvalMemory(step.view()),
        approvals,
        executeToolCall: step.toolPort.executeToolCall,
        messages: step.session.history,
        publish: step.publish,
        responderOf: (approval) => approval.responder,
        telemetry: attempt?.telemetry,
        signIns,
        tools,
        view: () => step.view(),
      });
      return { ...result, tools, turnId };
    }),
  );
  step.ctx.delete(SignInCompletedKey);
  const fulfilled = groups.flatMap((group) => (group.status === "fulfilled" ? [group.value] : []));
  const allPromoted = fulfilled.flatMap((run) => run.promotedTasks);
  const rejectedGroup = groups.find((group) => group.status === "rejected");
  if (rejectedGroup?.status === "rejected") {
    await cancelPromotedTasks(allPromoted);
    throw rejectedGroup.reason;
  }
  if (step.config.abortSignal?.aborted === true) {
    await cancelPromotedTasks(allPromoted);
  } else {
    try {
      const promotedRequests: RuntimeWorkflowTaskRequest[] = [];
      for (const run of fulfilled) {
        if (run.promotedTasks.length === 0) continue;
        const promoted = collectPromotedTasks({
          promotedTasks: run.promotedTasks,
          session: step.session,
          turnId: run.turnId,
        });
        step.session = promoted.session;
        promotedRequests.push(...promoted.workflowRequests);
      }
      if (promotedRequests.length > 0) {
        await step.apply(dispatch(step.view(), { tasks: promotedRequests }));
      }
    } catch (error) {
      await cancelPromotedTasks(allPromoted);
      throw error;
    }
  }
  await step.apply(settle(step.view(), { results: fulfilled.flatMap((run) => run.settled) }));
  const localAsks = fulfilled.flatMap((run) => run.approvals);
  if (localAsks.length > 0) {
    await step.apply(
      askRecheckedApprovals(step.view(), {
        requests: localAsks,
        responseAuthRequiredRequestIds: fulfilled.flatMap((run) =>
          responsePolicyRequestIds(run.tools, run.approvals),
        ),
      }),
    );
  }
  throwIfTurnAborted(step.config.abortSignal);
  const signIn = resolveInlineAuthorizationInterrupt({
    signIns: fulfilled.flatMap((run) => run.signIns),
  });
  if (signIn === undefined) return undefined;
  const byCallId = new Map(calls.map((approval) => [approval.call.callId, approval]));
  await applyWithSignInNotice(
    step,
    requireSignIn(step.view(), {
      calls: signIn.calls.map((stopped) => {
        const approval = byCallId.get(stopped.call.callId);
        return approval === undefined ? stopped : { ...stopped, approval };
      }),
      challenges: signIn.challenges,
      callsBack: step.hitl.callsBackFor(step),
    }),
    step.session.history,
  );
  return park(step);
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

const stepTools = new WeakMap<Step, Promise<StepCatalog>>();

function toolsOf(step: Step): Promise<StepCatalog> {
  let tools = stepTools.get(step);
  if (tools === undefined) {
    tools = step.policy.stepCatalog(step);
    stepTools.set(step, tools);
    tools.catch(() => stepTools.delete(step));
  }
  return tools;
}

const STEERED_SIGN_IN_REASON = "Cancelled because a new message arrived.";

async function withdrawSteeredSignIns(
  step: Step,
  input: HarnessStepInput | undefined,
): Promise<HarnessStepInput | undefined> {
  const names = [
    ...new Set(
      step
        .view()
        .signIns.map((challenge) =>
          isModelSignInName(challenge.name)
            ? (challenge.challenge.displayName ?? challenge.name)
            : challenge.name,
        ),
    ),
  ];
  if (names.length === 0) return input;
  await applyWithSignInNotice(step, withdrawSignIns(step.view(), STEERED_SIGN_IN_REASON));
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

function clearSteeredBy(step: Step): void {
  step.ctx.delete(SteeredByKey);
  const current = step.ctx.get(SessionKey);
  if (current !== undefined && current.auth.steeredBy !== undefined) {
    step.ctx.setVirtualContext(
      SessionKey,
      Object.freeze({
        ...current,
        auth: { current: current.auth.current, initiator: current.auth.initiator },
      }),
    );
  }
}

function callerApprovedSettled(step: Step, approved: readonly RunnableCall[]): boolean {
  const caller = step.ctx.get(AuthKey) ?? step.ctx.get(SessionKey)?.auth.current ?? null;
  if (caller === null || caller.principalType === "anonymous") return false;
  return approved.some(({ approval, step: parked }) => {
    if (approval.interactionId === undefined) return false;
    const responder = approval.responder ?? parked.requester ?? null;
    return responder !== null && sameResponder(caller, responder);
  });
}
