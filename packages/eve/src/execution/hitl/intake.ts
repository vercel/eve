import { effectiveModelId, hasSteerWorkStage } from "#definitions/harness/stack.js";
import type { ModelMessage } from "ai";

import type { ApprovalMemory } from "#approval/evaluation.js";
import { sameResponder } from "#approval/requester-only.js";
import { hostOf } from "#context/core-host.js";
import { AuthKey, SessionKey } from "#context/keys.js";
import { hasNativeAsyncContext } from "#context/container.js";
import { clearTurnSteeredBy, runWithDetachedAuthSnapshot } from "#context/turn-authority.js";
import { stepCatalog } from "#definitions/harness/stack.js";
import { recordAnswerResponders } from "#execution/core/answer-responders.js";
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
  failTurn,
  parkSession,
  stepSourceOf,
  type SessionStore,
  type StepRuntime,
} from "#execution/core/step-session.js";
import {
  createLockQueue,
  scheduleBatchIfConfigured,
} from "#execution/tool-port/tool-scheduling.js";
import { runApprovedCalls, signInReports } from "#execution/hitl/approved-calls.js";
import {
  projectAndFinalizeToolOutput,
  toolOutputScope,
} from "#execution/tool-port/project-tool-output.js";
import { SignInCompletedKey } from "#harness/authorization.js";
import type { LimitAsk } from "#harness/hitl/budget-request.js";
import {
  admitAnswers,
  approvalMemory,
  askApprovals,
  askRecheckedApprovals,
  checkResponders,
  clearQueuedInput,
  compactInput,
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
  withoutResponses,
  withdrawSignIns,
  withdrawUnavailable,
  type ResolvedStepInput,
  type RunnableCall,
} from "#harness/hitl/index.js";
import { signInAttemptKey } from "#harness/hitl/sign-ins.js";
import { resolveInlineAuthorizationInterrupt } from "#harness/inline-tool-authorization.js";
import { signInInteractionId } from "#harness/interaction-facts.js";
import { committedMessages, type Transition } from "#harness/session-machine/commit.js";
import { changeHistory } from "#harness/session-machine/history.js";
import { settledPhase, setWorkPhase } from "#harness/session-machine/suspended-steps.js";
import {
  completeSignIn,
  runnableCalls,
  saveContinuations,
  settle,
} from "#harness/session-machine/transitions.js";
import {
  detachedOwnerOfBatch,
  isDetachedOwnedBatch,
  type ApprovedCall,
  type Batch,
} from "#harness/session-machine/view.js";
import { SessionLimitDeclinedError, throwIfTurnAborted } from "#harness/turn-cancellation.js";
import type { HarnessStepInput, StepResult } from "#harness/types.js";
import { isModelSignInName } from "#models/definition.js";
import { SEARCH_TOOL_NAME } from "#protocol/catalog-tools.js";
import {
  attachClientContext,
  preserveClientContext,
  readClientContext,
} from "#shared/client-context.js";
import { DefinitionFailedError } from "#shared/definition-error.js";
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

async function parkForSignIn(
  runtime: StepRuntime,
  store: SessionStore,
  options: Omit<Parameters<typeof requireSignIn>[1], "waitOn">,
  history?: readonly ModelMessage[],
) {
  await applyEndingSignIns(
    runtime,
    store,
    requireSignIn(store.view(), {
      ...options,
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
  const completions = config.signInCompletions;
  if (completions?.challenges.length) {
    await apply(
      completeSignIn(view(), {
        completions: completions.challenges,
        declined: completions.declined,
        ...(completions.deferred !== undefined && { deferred: completions.deferred }),
      }),
    );
  }
  const weighed = await weighResponders(view(), {
    ctx,
    now: Date.now(),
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
  const check = checkResponders(view(), answered, Date.now(), ctx);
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
  const limit = settleLimit(store.view());
  if (limit.events.length) await store.apply(limit);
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
  return { approved, limit: limit.limit, settledApprovals: settled.answered };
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
  const previousSignInCompleted = runtime.ctx.get(SignInCompletedKey);
  const callSignInCompleted = signIns.completed(calls);
  runtime.ctx.setVirtualContext(SignInCompletedKey, async (result, failure) => {
    const owned =
      result.attemptId !== undefined &&
      calls.some((call) => call.signIns?.some(({ attemptId }) => attemptId === result.attemptId));
    if (owned) {
      await callSignInCompleted(result, failure);
      return;
    }
    await previousSignInCompleted?.(result, failure);
  });
  let ran: PromiseSettledResult<
    {
      readonly parked: (typeof groups)[number]["parked"];
      readonly tools: (typeof groups)[number]["tools"];
    } & Awaited<ReturnType<typeof runApprovedCalls>>
  >[];
  try {
    let sharedSchedule: Awaited<ReturnType<typeof scheduleBatchIfConfigured>>;
    if (calls.length > 1) {
      const modelId = effectiveModelId(runtime.ctx);
      try {
        sharedSchedule = await scheduleBatchIfConfigured(
          runtime.config.harness,
          store,
          calls.map((a) => a.call),
          modelId === undefined ? undefined : { id: modelId },
        );
      } catch (error) {
        if (!(error instanceof DefinitionFailedError)) throw error;
        return await failTurn(runtime, store, error, "REACTION_FAILED");
      }
    }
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
    if (previousSignInCompleted === undefined) runtime.ctx.delete(SignInCompletedKey);
    else runtime.ctx.setVirtualContext(SignInCompletedKey, previousSignInCompleted);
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
    await store.apply(
      askRecheckedApprovals(view(), {
        requests: asks,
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
  const projectBatch = async (batch: Batch, index: number): Promise<Batch> => {
    if (batch.owner !== undefined) return batch;
    const prior = priorBatches[index];
    const denials = Object.entries(batch.work).flatMap(([callId, work]) =>
      work.phase.kind === "settled" &&
      work.phase.result.type === "execution-denied" &&
      prior?.work[callId]?.phase.kind !== "settled"
        ? [{ callId, result: work.phase.result, work }]
        : [],
    );
    if (denials.length === 0) return batch;
    const activeScope = (scope ??= toolOutputScope(runtime, store));
    const projectDenial = ({ callId, result, work }: (typeof denials)[number]) =>
      projectAndFinalizeToolOutput(activeScope, {
        callId,
        definition: tools.get(work.call.toolName),
        output: result,
        toolInput: work.call.input,
        toolName: work.call.toolName,
      });
    let outputs: Awaited<ReturnType<typeof projectAndFinalizeToolOutput>>[];
    if (hasNativeAsyncContext) {
      outputs = await Promise.all(denials.map(projectDenial));
    } else {
      outputs = [];
      for (const denial of denials) outputs.push(await projectDenial(denial));
    }
    let nextBatch = batch;
    for (let i = 0; i < denials.length; i += 1) {
      const { callId, result } = denials[i]!;
      const output = outputs[i]!;
      if (output !== result) {
        changed = true;
        nextBatch = setWorkPhase(nextBatch, callId, () => settledPhase(output));
      }
    }
    return nextBatch;
  };
  let batches: Batch[];
  if (hasNativeAsyncContext) {
    batches = await Promise.all(settled.turn.batches.map(projectBatch));
  } else {
    batches = [];
    for (let i = 0; i < settled.turn.batches.length; i += 1) {
      batches.push(await projectBatch(settled.turn.batches[i]!, i));
    }
  }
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
    await store.apply(requestLimit(store.view(), ask), store.session().history);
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
