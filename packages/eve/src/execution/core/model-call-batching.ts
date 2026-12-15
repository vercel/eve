import type { ModelMessage } from "ai";

import {
  ContextContainer,
  contextStorage,
  isActiveContext,
  runWithIsolatedAsyncContext,
  type AlsContext,
} from "#context/container.js";
import { withCoreHost, type HostPorts, type StepLifecycleScope } from "#context/core-host.js";
import { ContextKey } from "#context/key.js";
import { BUNDLE_CONTEXT_KEY_NAME, SESSION_AGENT_CONTEXT_KEY_NAME } from "#context/key-names.js";
import {
  AgentIdentityKey,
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
import { createLogger } from "#context/logging.js";
import {
  assertCompatibleStateLayout,
  deserializeValidatedCoreEntries,
  serializeCoreEntries,
  STATE_LAYOUT_KEY,
} from "#context/serialize.js";
import { runOutsideWorkflowStep } from "#context/workflow-step.js";
import { hasStage, runHarnessObservers, type HarnessStack } from "#definitions/harness/stack.js";
import {
  inspectContinuations,
  type ContinuationDriver,
} from "#execution/core/continuation-driver.js";
import { runNextStage } from "#execution/core/harness-next.js";
import { clearTaskResults, workingTaskIds } from "#execution/core/running-work.js";
import {
  assertBareBudgetAllowed,
  createStepRuntimeAndStore,
  failTurnForEffect,
  hasQueuedTurnInput,
  openTurn,
  parkSession,
  waitFactsOf,
  waitOf,
  type SessionStore,
  type StepRuntime,
} from "#execution/core/step-session.js";
import type { HumanDecisions, HumanInputIntake } from "#execution/hitl/intake.js";
import { runModelStep } from "#execution/model-port/call/run.js";
import { handleStepResult, settleTurn } from "#execution/step/after-model.js";
import { isReplyInput, replyDirectly } from "#execution/step/direct-reply.js";
import { consumeTaskWake, prepareTurnInput, settleRuntimeWork } from "#execution/step/intake.js";
import { withToolStartCheckpoint } from "#execution/tool-port/call-executor.js";
import { GenerationSteering } from "#harness/generation-steering.js";
import {
  coalesceTurnInputs,
  createUserMessage,
  mergeUploadPolicies,
  normalizeMessage,
  userContentOf,
} from "#harness/messages.js";
import { eventsOf } from "#harness/publication.js";
import {
  applyTransition,
  dropClosedRecords,
  sessionView,
  unchangedBy,
  type Publish,
} from "#harness/session-machine/commit.js";
import {
  appliedSession,
  currentProjection,
  enterSessionProjection,
  foldPublication,
  recordAppliedSession,
  saveProjection,
  saveSessionProjection,
  stepProjection,
} from "#harness/session-machine/current.js";
import { commitDataFact } from "#harness/session-machine/data.js";
import { admitDeliveries, endSession } from "#harness/session-machine/deliveries.js";
import { changeHistory } from "#harness/session-machine/history.js";
import {
  cancel,
  clear,
  clearQueuedClientContext,
  clearQueuedTurnInput,
  controlDeliveryFor,
  controlled,
  fail,
  interruptStartedCalls,
  join,
  queueTurnInput,
  settle,
} from "#harness/session-machine/transitions.js";
import {
  activeTurnId,
  committedEndingStep,
  endingStepKeys,
  isBetweenTurns,
  storedProjection,
  turnPosition,
} from "#harness/session-machine/view.js";
import { announceWaiting } from "#harness/session-machine/waiting.js";
import {
  isTurnCancellation,
  throwIfTurnAborted,
  TurnCancelledError,
} from "#harness/turn-cancellation.js";
import type {
  HarnessSession,
  HarnessStepInput,
  KernelConfig,
  SessionPublication,
  StepFn,
  StepInstrumentation,
  StepOutcome,
  StepResult,
} from "#harness/types.js";
import { withUsageSink } from "#harness/usage-sink.js";
import { activeStepAdmission } from "#kernel/admission.js";
import { earliestWakeAt } from "#kernel/continuation.js";
import {
  decideNext,
  parksBeforeTurn,
  queueTurnInputFirst,
  type KernelSnapshot,
} from "#kernel/decide.js";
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
import { dueContinuations, sessionWait } from "#kernel/wait.js";
import type { SessionEvent } from "#protocol/session-event.js";
import { activeTurnIdOf, type SessionProjection } from "#protocol/session-projection.js";
import { copyView } from "#protocol/session-projection/fold.js";
import { openRequests, openSignIns } from "#protocol/session-projection/reader.js";
import type { SessionUsageLimit } from "#shared/agent-definition.js";
import {
  hasEphemeralClientContext,
  hasWakingTurnInput,
  omitClientContext,
  readClientContext,
} from "#shared/client-context.js";
import { inputTextKey } from "#shared/input-text.js";
import { awaitsProviderToolResult } from "#shared/provider-tool-history.js";
import type { SessionAuthContext, SessionCapabilities } from "#shared/session-types.js";
import type { UploadPolicy } from "#shared/upload-policy.js";

const log = createLogger("execution.core-step");

interface SliceResult extends StepResult {
  readonly stepsRun: number;
}

export function canContinueModelCallBatch(input: {
  readonly lastCall: boolean;
  readonly steeringSignal?: AbortSignal;
  readonly result: StepResult;
  readonly projection: SessionProjection;
}): boolean {
  if (
    input.lastCall ||
    input.steeringSignal?.aborted === true ||
    input.result.outcome.kind !== "continue" ||
    input.result.outcome.checkpoint === true
  ) {
    return false;
  }

  const { state } = input.result.session;
  const view = sessionView(input.projection, state);
  if ((view.turn.continuations ?? []).length > 0) return false;
  const facts = waitFactsOf(view, state);
  const hasOtherPersonWait =
    facts.hasOtherPersonWait || openSignIns(input.projection.view).length > 0;
  return (
    sessionWait({ ...facts, hasQueuedTurnInput: false, hasOtherPersonWait }, 0, []).kind !==
    "waiting"
  );
}

export async function runSlice(input: {
  readonly steeringSignal?: AbortSignal;
  readonly initialInput: HarnessStepInput | undefined;
  readonly initialSession: HarnessSession;
  readonly maxSteps: number;
  readonly runStep: (input: {
    readonly firstCall: boolean;
    readonly lastCall: boolean;
    readonly session: HarnessSession;
    readonly stepInput: HarnessStepInput | undefined;
  }) => Promise<StepResult>;
}): Promise<SliceResult> {
  let session = input.initialSession;
  let stepInput = input.initialInput;
  let stepsRun = 0;

  while (true) {
    const lastCall = stepsRun + 1 >= input.maxSteps;
    const result = await input.runStep({
      firstCall: stepsRun === 0,
      lastCall,
      session,
      stepInput,
    });
    stepsRun++;
    if (
      !canContinueModelCallBatch({
        lastCall,
        steeringSignal: input.steeringSignal,
        result,
        projection: storedProjection(result.session.state),
      })
    ) {
      return { ...result, stepsRun };
    }
    session = result.session;
    stepInput = undefined;
  }
}

class MissingContinuationDriverError extends Error {
  constructor(kind: string, callId: string) {
    super(`No continuation driver is registered for kind "${kind}" (tool call "${callId}").`);
    this.name = "MissingContinuationDriverError";
  }
}

export async function clearSession(runtime: StepRuntime, store: SessionStore): Promise<StepResult> {
  const delivery = controlDeliveryFor(store.view(), runtime.config.controlDelivery);
  await store.apply(controlled(delivery, "clear", (cause) => clear(store.view(), { cause })));
  return {
    outcome: { kind: "idle" },
    session: clearTaskResults(store.session()),
  };
}

export function createBareKernel(config: KernelConfig): StepFn {
  assertBareBudgetAllowed(config);
  const environment = config.environment ?? "unknown";
  const eveVersion = config.eveVersion ?? "0.0.0";
  config.instrumentation?.installAiSdkWarningLogger();
  let deferCallerSteeredClear = config.deferCallerSteeredClear === true;
  const consumeDeferCallerSteeredClear = (): boolean => {
    if (!deferCallerSteeredClear) return false;
    deferCallerSteeredClear = false;
    return true;
  };

  async function runStep(
    initialSession: Readonly<Parameters<StepFn>[0]>,
    input?: HarnessStepInput,
  ): Promise<StepResult> {
    const run = async (): Promise<StepResult> => {
      const executeStep = async (instrumentation?: StepInstrumentation) => {
        const current = instrumentation?.session ?? initialSession;
        const ctx: AlsContext = config.ctx;
        const live = stepProjection(ctx, current.state);
        const generation = new GenerationSteering({
          abortSignal: config.abortSignal,
          outputStarted: turnPosition(live.read()).assistantOutputStarted,
          steeringSignal: config.steeringSignal,
        });
        let frameworkTools: ReadonlySet<string> = new Set();
        const isFrameworkTool = (name: string) => frameworkTools.has(name);
        const emit =
          instrumentation?.createHandleEvent({
            handleEvent: config.handleEvent,
            isFrameworkTool,
          }) ?? config.handleEvent;
        const publish: Publish = async (publication, messages) => {
          for (const event of eventsOf(publication)) generation.beforeEvent(event);
          if (emit !== undefined) await emit(publication, messages);
          else live.record(publication);
        };
        const { runtime, store } = createStepRuntimeAndStore({
          config,
          consumeDeferCallerSteeredClear,
          ctx,
          emit,
          instrumentation,
          isFrameworkTool,
          live,
          publish,
          session: current,
          setFrameworkTools: (names) => {
            frameworkTools = names;
          },
        });
        try {
          const result = await runOutsideWorkflowStep(() =>
            withUsageSink(ctx, publish, () => driveKernel(runtime, store, input, generation)),
          );
          return { ...result, session: saveProjection(result.session, live.read()) };
        } finally {
          generation.dispose();
        }
      };
      const hasInput =
        input !== undefined && (input.message !== undefined || (input.answers?.length ?? 0) > 0);
      return (
        config.instrumentation?.runStep(
          { environment, eveVersion, hasInput, session: initialSession },
          executeStep,
        ) ?? executeStep()
      );
    };
    return config.hostPorts === undefined ? run() : withCoreHost(config.hostPorts, run);
  }

  return runStep;
}

async function driveKernel(
  runtime: StepRuntime,
  store: SessionStore,
  input: HarnessStepInput | undefined,
  generation: GenerationSteering,
): Promise<StepResult> {
  const { config } = runtime;
  const view = () => store.view();
  if (config.control !== undefined) return await config.control(runtime, store);
  if (isReplyInput(store, input)) return await replyDirectly(runtime, store, input!);

  const ending = endingStepKeys(view());
  const snapshot = (hasQueued = false): KernelSnapshot => {
    const v = view();
    const session = store.session();
    const activeTurnId = activeTurnIdOf(v.projection);
    return {
      activeTurnId,
      awaitsProviderToolResult: awaitsProviderToolResult(session.history),
      blocked: waitOf(runtime, store, { hasQueuedTurnInput: hasQueued }).kind === "waiting",
      continuations: dueContinuations(
        inspectContinuations(runtime, store, activeTurnId),
        config.now?.() ?? Date.now(),
      ),
      endingStepCommitted: committedEndingStep(v, ending),
      hasQueuedClientContext: hasEphemeralClientContext(v.turn.queued),
      hasQueuedTurnInput: hasQueuedTurnInput(v),
      queuedMessagePresent: v.turn.queued?.message !== undefined,
      workingTaskIds: workingTaskIds(session),
    };
  };
  const idle = (): StepResult => ({ outcome: { kind: "idle" }, session: store.session() });

  const runtimeWork = await settleRuntimeWork(runtime, store, input);
  if (runtimeWork === undefined) return idle();
  const { hitl } = config;
  let intake: HumanInputIntake;
  let decided: HumanDecisions;
  if (hitl !== undefined) {
    intake = await hitl.admit(runtime, store, runtimeWork.input, {
      takeQueued: !runtimeWork.waited,
    });
    if (intake.kind === "stop") return intake.result;
    decided = await hitl.settle(runtime, store, intake);
  } else {
    assertBareBudgetAllowed(config);
    if (
      runtimeWork.input?.answers?.length ||
      config.signInCompletions?.challenges.length ||
      view().signIns.length > 0
    ) {
      throw new Error("HITL answers and sign-ins are unavailable in bare mode.");
    }
    const prior = runtimeWork.waited ? undefined : view().turn.queued;
    if (prior !== undefined) await store.apply(clearQueuedTurnInput(view()));
    const merged =
      prior !== undefined && runtimeWork.input !== undefined
        ? coalesceTurnInputs(prior, runtimeWork.input)
        : (runtimeWork.input ?? prior);
    intake = {
      consumedMessage: false,
      input: merged,
      kind: "run",
      message: merged?.message,
      opensTurn: merged?.message !== undefined || (merged?.context?.length ?? 0) > 0,
      steer: merged?.message !== undefined,
    };
    decided = { approved: [], settledApprovals: false };
  }
  let received = intake.input;
  let message = intake.message;
  const settled = snapshot();
  if (
    hitl !== undefined &&
    queueTurnInputFirst(settled, {
      approvedCount: decided.approved.length,
      settledApprovals: decided.settledApprovals,
    })
  ) {
    received = await hitl.defer(store, received);
    message = undefined;
  }
  const beforeTurn = snapshot(hasWakingTurnInput(received) || hasQueuedTurnInput(view()));
  if (parksBeforeTurn(beforeTurn, decided.approved.length)) {
    if (hitl !== undefined) await hitl.queue(store, received);
    else await store.apply(queueTurnInput(view(), received));
    return parkSession(runtime, store, earliestWakeAt(beforeTurn.continuations));
  }
  const turn = await prepareTurnInput(store, received, {
    consumedMessage: intake.consumedMessage,
    ctx: runtime.ctx,
  });
  const deliveries = deliveriesOf(input, received);
  if (intake.opensTurn) {
    const failed = await openTurn(runtime, store, {
      deliveries,
      input: [...turn.ephemeral, ...turn.messages],
      message,
    });
    if (failed !== undefined) return failed;
  } else {
    if (deliveries !== undefined) await store.apply(join(view(), { deliveries }));
    if (activeTurnIdOf(view().projection) === undefined) return idle();
  }
  const stopped =
    (await failTurnForEffect(runtime, store)) ??
    (hitl !== undefined
      ? await hitl.apply(runtime, store, decided)
      : (await store.apply(settle(view(), { results: [] }, config.continuations)), undefined));
  if (stopped !== undefined) return stopped;

  const driverFor = (kind: string, callId: string) => {
    const driver = config.continuations?.find((entry) => entry.kind === kind);
    if (driver === undefined) throw new MissingContinuationDriverError(kind, callId);
    return driver;
  };
  const step = { hasTurnMessages: turn.messages.length > 0, runtimeEndsTurn: runtimeWork.endsTurn };
  let next = decideNext(snapshot(), step);
  while (next.kind === "cancel_continuation") {
    await driverFor(next.continuationKind, next.callId).cancel(runtime, store, next.callId);
    next = decideNext(snapshot(), step);
  }
  const explicitTaskWake = consumeTaskWake(store);
  const callWake = view().turn.next?.lastReason === "call";
  const freshInput = turn.messages.length > 0 || intake.opensTurn;
  const nextReason: "tasks" | "call" | "input" | undefined = explicitTaskWake
    ? "tasks"
    : callWake
      ? "call"
      : runtimeWork.waited
        ? "tasks"
        : freshInput
          ? "input"
          : undefined;
  const invokeModel = (
    appended?: Parameters<NonNullable<Parameters<typeof runNextStage>[2]["runModel"]>>[0],
  ) =>
    runModelStep(runtime, store, {
      generation,
      onResponse: (response) => handleStepResult(runtime, store, response),
      turn:
        appended === undefined
          ? modelTurn
          : { ...modelTurn, messages: [...modelTurn.messages, appended] },
    });
  const runNext = (
    defaultAction: Parameters<typeof runNextStage>[2]["defaultAction"],
    reason: "tasks" | "call" | "input" | "model",
  ) =>
    runNextStage(runtime, store, {
      abortSignal: generation.signal,
      defaultAction,
      reason,
      runModel: invokeModel,
      settle: (settledTurn) => settleTurn(runtime, store, settledTurn),
      clientContext: modelTurn.clientContext,
      turnInput: modelTurn.messages,
    });
  let modelTurn = turn;
  const requeue = () => {
    const nextInput = received && { ...received, message: turn.message };
    return hitl !== undefined
      ? hitl.queue(store, nextInput, true)
      : store.apply(queueTurnInput(view(), nextInput));
  };
  switch (next.kind) {
    case "resume_continuation": {
      const driver = driverFor(next.continuationKind, next.callId);
      if (next.requeueTurnInput) await requeue();
      return await driver.resume(runtime, store, next.callId);
    }
    case "call_model": {
      const queued = next.takeQueuedClientContext
        ? readClientContext(view().turn.queued)
        : undefined;
      if (queued !== undefined) {
        await store.apply(clearQueuedClientContext(view()));
        modelTurn = { ...turn, clientContext: [...queued, ...(turn.clientContext ?? [])] };
      }
      return nextReason === undefined
        ? await invokeModel()
        : await runNext(() => ({ model: true }), nextReason);
    }
    case "park":
      return parkSession(runtime, store, next.wakeAt);
    case "yield_queued":
      await requeue();
      return { outcome: { kind: "continue" }, session: store.session() };
    case "hold":
      return await runNext(() => ({ wait: "tasks" }), nextReason ?? "model");
    case "settle_turn":
      return await runNext(() => ({ settle: {} }), nextReason ?? "model");
  }
}

function deliveriesOf(
  ...inputs: readonly (HarnessStepInput | undefined)[]
): HarnessStepInput["deliveries"] {
  const byId = new Map<string, NonNullable<HarnessStepInput["deliveries"]>[number]>();
  for (const delivery of inputs.flatMap((input) => input?.deliveries ?? [])) {
    if (!byId.has(delivery.deliveryId)) byId.set(delivery.deliveryId, delivery);
  }
  return byId.size === 0 ? undefined : [...byId.values()];
}

export const AnswerRespondersKey = new ContextKey<
  Readonly<Record<string, SessionAuthContext | null>>
>("eve.answerResponders");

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
  const liveIds = new Set<string>();
  for (const response of Object.values(view.responses)) {
    if (view.interactions[response.interactionId]?.status === "open") {
      liveIds.add(response.responseId);
    }
  }
  for (const answer of answers) {
    map.set(
      answer.responseId,
      answer.responder !== undefined ? answer.responder : defaultResponder,
    );
    if (view.interactions[answer.interactionId]?.status === "open") {
      liveIds.add(answer.responseId);
    }
  }
  const kept = new Map<string, SessionAuthContext | null>();
  const closed: [string, SessionAuthContext | null][] = [];
  for (const [id, responder] of map.entries()) {
    if (liveIds.has(id)) kept.set(id, responder);
    else closed.push([id, responder]);
  }
  for (const [id, responder] of closed.slice(-32)) kept.set(id, responder);
  ctx.set(AnswerRespondersKey, Object.fromEntries(kept));
}

const EMPTY_HOST_PORTS: HostPorts = {};

const RESPONDER_STEER_DISALLOWED_FIELDS: ReadonlySet<string> = new Set([
  "message",
  "context",
  "history",
  "outputSchema",
  "turnPolicy",
  "uploadPolicy",
  "frameworkMessageKind",
]);

export function stripResponderSteerInput(input: HarnessStepInput): HarnessStepInput {
  const {
    [inputTextKey]: _inputText,
    deliveries,
    ...rest
  } = omitClientContext(input) as HarnessStepInput & Record<string, unknown>;
  const stripped = Object.fromEntries(
    Object.entries(rest).filter(([key]) => !RESPONDER_STEER_DISALLOWED_FIELDS.has(key)),
  );
  return {
    ...stripped,
    ...(deliveries !== undefined && {
      deliveries: deliveries.map(({ deliveryId }) => ({ deliveryId, parts: [] })),
    }),
  } as HarnessStepInput;
}

export type CoreStop = "cancel" | { readonly code: string; readonly message: string };

export type CoreControl = "clear" | "compact" | { readonly kind: "end"; readonly reason?: string };

export interface CoreSnapshot {
  readonly activeUploadPolicy?: UploadPolicy;
  readonly session: HarnessSession;
  readonly serializedContext: Record<string, unknown>;
  readonly react: (facts: readonly SessionEvent[]) => Promise<void>;
}

export interface CoreStepInput {
  readonly agentIdentity?: AgentIdentity;
  readonly harness: HarnessStack;
  readonly cacheScope?: string;
  readonly defaultSettings?: KernelConfig["defaultSettings"];
  readonly eagerToolExecution?: boolean;
  readonly resolveModel: KernelConfig["resolveModel"];
  readonly sessionUsageLimit?: SessionUsageLimit;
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
    messages?: readonly ModelMessage[],
  ) => Promise<void> | void;
  readonly checkpoint?: (snapshot: CoreSnapshot) => Promise<void>;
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

export type CoreStepSubsystems = Pick<KernelConfig, "backgroundTasks" | "compaction" | "hitl">;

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

export function runBareCoreStep(input: CoreStepInput): Promise<CoreStepResult> {
  return runCoreStepWithSubsystems(input, {});
}

export async function runCoreStepWithSubsystems(
  input: CoreStepInput,
  subsystems: CoreStepSubsystems,
): Promise<CoreStepResult> {
  assertBareBudgetAllowed({ hitl: subsystems.hitl, sessionUsageLimit: input.sessionUsageLimit });
  if (input.control === "compact" && subsystems.compaction === undefined) {
    throw new Error("Compaction is unavailable in bare mode.");
  }
  const hostPorts = input.hostPorts ?? EMPTY_HOST_PORTS;
  const stepLifecycle = hostPorts.stepLifecycle;
  const execute = async (): Promise<CoreStepResult> => {
    const stack = input.harness;
    const ctx = await hydrateCoreContext(input.serializedContext, stepLifecycle?.seedContext);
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

    let currentHistory: readonly ModelMessage[] = input.session.history;
    let lifecycleScope: StepLifecycleScope | undefined;

    const getProj = () => currentProjection(ctx);
    const save = (s: HarnessSession) => saveSessionProjection(s, ctx);
    const viewOf = (s: HarnessSession) => sessionView(getProj(), s.state);
    const flushPendingData = async (messages?: readonly ModelMessage[]) => {
      const pendingData = ctx.get(PendingDataPublicationsKey);
      if (pendingData === undefined || pendingData.length === 0) return;
      const queued = pendingData.splice(0);
      if (getProj().view.session.status === "ended") return;
      for (const { data, scope } of queued) {
        const dataEvent = foldPublication(ctx, commitDataFact(data, scope));
        await input.onEvent?.(dataEvent, messages);
      }
    };

    const publish = async (publication: SessionPublication, messages?: readonly ModelMessage[]) => {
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
          view: getProj().view,
        });
        await flushPendingData(messages);
        if (canCancel) throwIfTurnAborted(hookCancellation.signal);
      }
    };
    const snapshot = (session: HarnessSession): CoreSnapshot => ({
      activeUploadPolicy: isBetweenTurns(getProj()) ? undefined : ctx.get(UploadPolicyKey),
      react: (facts) =>
        reactTo(ctx, stack, facts, session.history, !isActiveContext(ctx), input.priority),
      serializedContext: serializeCoreContext(ctx),
      session: dropClosedRecords(save(session), getProj()),
    });
    const runCheckpoint =
      input.checkpoint === undefined
        ? undefined
        : async (session: HarnessSession) => {
            await lifecycleScope?.checkpoint?.(session);
            await input.checkpoint!(snapshot(session));
          };

    const kernelConfig: KernelConfig = {
      ...input,
      ...subsystems,
      abortSignal: effectiveAbortSignal,
      checkpoint: runCheckpoint,
      control: undefined,
      ctx,
      eagerToolExecution: input.eagerToolExecution === true,
      handleEvent: publish,
      hostPorts,
    };

    let session = input.session;
    let effectiveInput = input.input;
    let slice!: SliceResult;
    let cancelled = false as boolean;
    let computedIdleWakeAt: number | undefined;

    await contextStorage.run(ctx, async () => {
      enterSessionProjection(ctx, session.state);
      const proj = getProj();
      const beforeView = copyView(proj.view);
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
      const position = turnPosition(proj);
      const base = {
        deliveryAuth: effectiveInput?.auth,
        deliverySteeredBy: effectiveInput?.steeredBy,
        hasDelivery:
          effectiveInput !== undefined &&
          (hasMsg || hasMatchingAnswers || (effectiveInput.deliveries?.length ?? 0) > 0),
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
      const parent = ctx.get(ParentSessionKey);
      const predecessor = ctx.get(SessionPredecessorKey);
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
        turn: { id: activeTurnId(position), sequence: position.sequence },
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
        recordAnswerResponders(
          ctx,
          getProj().view,
          effectiveInput.answers!,
          explicitResponder ?? null,
        );
      }

      const wasEnded = beforeView.session.status === "ended";
      const authStep = hostPorts.authorization?.consumeCallbacks?.({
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
      const activeKernelConfig: KernelConfig =
        signInCompletions === undefined ? kernelConfig : { ...kernelConfig, signInCompletions };
      const activeStep = createBareKernel(activeKernelConfig);

      const runBody = async (): Promise<void> => {
        const cancelContinuations = async (from: HarnessSession): Promise<HarnessSession> => {
          if (!input.continuations?.length) return from;
          const pending = viewOf(from).turn.continuations ?? [];
          if (pending.length === 0) return from;
          return (
            await createBareKernel({
              ...activeKernelConfig,
              control: async (runtime, store) => {
                for (const { callId, kind } of [...pending].reverse()) {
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
          input.stop === undefined && (input.control === undefined || input.control === "compact")
            ? await settleInterruptedCalls(ctx, session, publish, input.continuations)
            : { exhausted: false, session };
        session = recovery.session;
        const endNow = async (
          from: HarnessSession,
          cause: { readonly hook: string } | { readonly policy: string } | undefined,
          stepsRun: number,
        ) => {
          const current = await cancelContinuations(from);
          const projection = getProj();
          const view = sessionView(projection, current.state);
          const ended =
            projection.view.session.status === "ended"
              ? current
              : await applyTransition(
                  current,
                  unchangedBy(
                    endSession(
                      projection,
                      cause !== undefined
                        ? { cause, outcome: "completed" }
                        : { control: controlDeliveryFor(view), outcome: "completed" },
                    ),
                    { batches: [], remembered: view.turn.remembered },
                  ),
                  publish,
                );
          slice = {
            outcome: { kind: "ended", output: undefined },
            session: save(ended),
            stepsRun,
          };
        };
        if (input.control !== undefined) {
          if (getProj().view.session.status === "ended") {
            slice = {
              outcome: { kind: "ended", output: undefined },
              session: save(session),
              stepsRun: 0,
            };
            return;
          }
          if (typeof input.control === "object") {
            const { reason } = input.control;
            await endNow(
              session,
              reason !== undefined && reason.length > 0 ? { policy: reason } : undefined,
              0,
            );
            return;
          }
          let current = input.control === "clear" ? await cancelContinuations(session) : session;
          if (!turnPosition(getProj()).sessionStarted) {
            current = await applyTransition(
              current,
              unchangedBy(admitDeliveries([], { start: {} }), viewOf(current).turn),
              publish,
            );
          }
          const controlled = await createBareKernel({
            ...activeKernelConfig,
            control:
              input.control === "clear"
                ? clearSession
                : async (runtime, store) => {
                    const compacted = await runtime.config.compaction!.compact(runtime, store);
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
            session: save(controlled.session),
            stepsRun: 0,
          };
          return;
        }
        const stopWith = async (stop: CoreStop, from: HarnessSession) => {
          const current = stop === "cancel" ? await cancelContinuations(from) : from;
          const view = viewOf(current);
          const stopped = await applyTransition(
            current,
            stop === "cancel" ? cancel(view) : fail(view, stop),
            publish,
          );
          const { outputSchema: _clearedSchema, ...settled } = save(stopped);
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
          const projection = getProj();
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
                      ...(ignoredDroppedAnswerDelivery && {
                        ignored: { reason: "unknown-or-unauthorized-response" },
                      }),
                    })),
                    turnPosition(projection).sessionStarted ? {} : { start: {} },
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
        const announced = announceWaiting(beforeView, getProj().view);
        if (announced.length > 0) {
          await publish(announced);
          slice = { ...slice, session: save(slice.session) };
        }
        const endRequest =
          getProj().view.session.status === "ended" ? undefined : lifecycleScope?.requestedEnd?.();
        if (endRequest !== undefined) {
          await endNow(slice.session, { hook: endRequest.hook }, slice.stepsRun);
        }
      };
      let idleWakeAt: number | undefined;
      try {
        await runBody();
        authStep?.cleanup?.();
        if (
          lifecycleScope !== undefined &&
          !wasEnded &&
          getProj().view.session.status === "ended"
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
  stack: HarnessStack,
  facts: readonly SessionEvent[],
  history: HarnessSession["history"],
  isolate: boolean,
  priority?: "foreground" | "background",
): Promise<void> {
  if (facts.length === 0 || !hasStage(stack, "on")) return;
  try {
    const run = () =>
      contextStorage.run(ctx, () => runHarnessObservers(ctx, stack, facts, history));
    await (isolate ? runWithIsolatedAsyncContext(run, { priority }) : run());
  } catch (error) {
    log.warn("the harness event handlers could not run", { error });
  }
}

const CORE_SKIP_CONTEXT_KEYS: ReadonlySet<string> = new Set([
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
