import { activeTurnIdOf } from "#protocol/session-projection.js";
import type { AlsContext } from "#context/container.js";
import { runOutsideWorkflowStep } from "#context/workflow-step.js";
import { clearTaskResults, workingTaskIds } from "#execution/core/background-tasks.js";
import { inspectContinuations } from "#execution/core/continuation-driver.js";
import { runNextStage } from "#execution/core/harness-next.js";
import { withCoreHost } from "#context/core-host.js";
import { admitHumanInput, applyHumanDecisions, settleHumanInput } from "#execution/hitl/intake.js";
import { runModelStep } from "#execution/model-port/call/run.js";
import { handleStepResult, settleTurn } from "#execution/step/after-model.js";
import { isReplyInput, replyDirectly } from "#execution/step/direct-reply.js";
import { consumeTaskWake, prepareTurnInput, settleRuntimeWork } from "#execution/step/intake.js";
import {
  createStepRuntimeAndStore,
  failTurnForEffect,
  hasQueuedTurnInput,
  openTurn,
  parkSession,
  type SessionStore,
  type StepRuntime,
  waitOf,
} from "#execution/core/step-session.js";
import { GenerationSteering } from "#harness/generation-steering.js";
import {
  compactInput,
  openDeferredApprovals,
  queueInput,
  turnInputOnly,
  withoutTurnInput,
} from "#harness/hitl/index.js";
import { eventsOf } from "#harness/publication.js";
import type { Publish } from "#harness/session-machine/commit.js";
import { saveProjection, stepProjection } from "#harness/session-machine/current.js";
import {
  clear,
  clearQueuedClientContext,
  controlDeliveryFor,
  controlled,
  join,
} from "#harness/session-machine/transitions.js";
import {
  committedEndingStep,
  endingStepKeys,
  turnPosition,
} from "#harness/session-machine/view.js";
import type {
  HarnessStepInput,
  KernelConfig,
  StepFn,
  StepInstrumentation,
  StepResult,
} from "#harness/types.js";
import { withUsageSink } from "#harness/usage-sink.js";
import {
  hasEphemeralClientContext,
  hasWakingTurnInput,
  readClientContext,
} from "#shared/client-context.js";
import {
  decideNext,
  parksBeforeTurn,
  queueTurnInputFirst,
  type KernelSnapshot,
} from "#kernel/decide.js";
import { earliestWakeAt } from "#kernel/continuation.js";
import { promptCacheState, promptCacheWakeAt } from "#kernel/session-state.js";
import { dueContinuations } from "#kernel/wait.js";
import { awaitsProviderToolResult } from "#shared/provider-tool-history.js";

class MissingContinuationDriverError extends Error {
  constructor(kind: string, callId: string) {
    super(`No continuation driver is registered for kind "${kind}" (tool call "${callId}").`);
    this.name = "MissingContinuationDriverError";
  }
}

export async function clearSession(runtime: StepRuntime, store: SessionStore): Promise<StepResult> {
  const delivery = controlDeliveryFor(store.view(), runtime.config.controlDelivery);
  await store.apply(controlled(delivery, "clear", (cause) => clear(store.view(), { cause })));
  const cleared = clearTaskResults(store.session());
  return {
    outcome: { kind: "idle" },
    session: { ...cleared, state: promptCacheState.write(cleared.state, undefined) },
  };
}

export function createKernel(config: KernelConfig): StepFn {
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
  if (runtime.config.control !== undefined) return await runtime.config.control(runtime, store);
  if (isReplyInput(store, input)) return await replyDirectly(runtime, store, input!);

  const ending = endingStepKeys(store.view());
  const snapshot = (hasQueued = false): KernelSnapshot => {
    const view = store.view();
    const session = store.session();
    const activeTurnId = activeTurnIdOf(view.projection);
    return {
      activeTurnId,
      awaitsProviderToolResult: awaitsProviderToolResult(session.history),
      blocked: waitOf(runtime, store, { hasQueuedTurnInput: hasQueued }).kind === "waiting",
      continuations: dueContinuations(
        inspectContinuations(runtime, store, activeTurnId),
        runtime.config.now?.() ?? Date.now(),
      ),
      endingStepCommitted: committedEndingStep(view, ending),
      hasQueuedClientContext: hasEphemeralClientContext(view.turn.queued),
      hasQueuedTurnInput: hasQueuedTurnInput(view),
      queuedMessagePresent: view.turn.queued?.message !== undefined,
      workingTaskIds: workingTaskIds(session),
    };
  };
  const idle = (): StepResult => ({ outcome: { kind: "idle" }, session: store.session() });

  const runtimeWork = await settleRuntimeWork(runtime, store, input);
  if (runtimeWork === undefined) return idle();
  await store.apply(openDeferredApprovals(store.view()));
  const intake = await admitHumanInput(runtime, store, runtimeWork.input, {
    takeQueued: !runtimeWork.waited,
  });
  if (intake.kind === "stop") return intake.result;
  let received = intake.input;
  let message = intake.message;
  const decided = await settleHumanInput(runtime, store, intake);
  const settled = snapshot();
  if (
    queueTurnInputFirst(settled, {
      approvedCount: decided.approved.length,
      settledApprovals: decided.settledApprovals,
    })
  ) {
    await store.apply(queueInput(store.view(), turnInputOnly(received)));
    received = withoutTurnInput(received);
    message = undefined;
  }
  const beforeTurn = snapshot(hasWakingTurnInput(received) || hasQueuedTurnInput(store.view()));
  if (parksBeforeTurn(beforeTurn, decided.approved.length)) {
    await store.apply(queueInput(store.view(), compactInput(received)));
    const wait = waitOf(runtime, store);
    const cacheAt = promptCacheWakeAt(store.session().state);
    if (
      runtime.config.refreshPromptCache !== undefined &&
      wait.kind === "waiting" &&
      wait.reasons.some((reason) => reason !== "person") &&
      cacheAt !== undefined &&
      cacheAt <= (runtime.config.now?.() ?? Date.now())
    ) {
      await runtime.config.refreshPromptCache(runtime, store);
    }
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
    if (deliveries !== undefined) await store.apply(join(store.view(), { deliveries }));
    if (activeTurnIdOf(store.view().projection) === undefined) return idle();
  }
  const stopped =
    (await failTurnForEffect(runtime, store)) ??
    (await applyHumanDecisions(runtime, store, decided));
  if (stopped !== undefined) return stopped;

  const driverFor = (kind: string, callId: string) => {
    const driver = runtime.config.continuations?.find((entry) => entry.kind === kind);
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
  const callWake = store.view().turn.next?.lastReason === "call";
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
  const requeue = () =>
    store.apply(
      queueInput(store.view(), turnInputOnly(received && { ...received, message: turn.message })),
    );
  switch (next.kind) {
    case "resume_continuation": {
      const driver = driverFor(next.continuationKind, next.callId);
      if (next.requeueTurnInput) await requeue();
      return await driver.resume(runtime, store, next.callId);
    }
    case "call_model": {
      const queued = next.takeQueuedClientContext
        ? readClientContext(store.view().turn.queued)
        : undefined;
      if (queued !== undefined) {
        await store.apply(clearQueuedClientContext(store.view()));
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
