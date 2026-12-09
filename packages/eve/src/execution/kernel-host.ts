import { activeTurnIdOf } from "#protocol/session-projection.js";
import { type AlsContext, contextStorage } from "#context/container.js";
import { runProgramStep, stopProgram } from "#execution/code-mode/program-step.js";
import { programOf, runnableProgram } from "#execution/code-mode/programs.js";
import { compactHistory } from "#execution/compaction/step.js";
import { admitHumanInput, applyHumanDecisions, settleHumanInput } from "#execution/hitl/intake.js";
import { runModelStep } from "#execution/model-port/call/run.js";
import { handleStepResult, settleTurn } from "#execution/step/after-model.js";
import { isReplyInput, replyDirectly } from "#execution/step/direct-reply.js";
import { prepareTurnInput, settleRuntimeWork, type TurnInput } from "#execution/step/intake.js";
import {
  createStepRuntimeAndStore,
  failTurnForEffect,
  hasQueuedTurnInput,
  isSessionBlocked,
  openTurn,
  parkSession,
  type SessionStore,
  type StepRuntime,
} from "#execution/step-session.js";
import { withCoreHost } from "#execution/core-host.js";
import { workflowToolContinuations } from "#execution/tools/workflow/runs.js";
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
import { resolveInstalledPackageInfo } from "#internal/application/package.js";
import { readClientContext } from "#internal/client-context.js";
import {
  advance,
  initialKernelState,
  isTerminalEffect,
  type KernelEffect,
  type KernelEvent,
  type KernelSnapshot,
  type KernelState,
  type TerminalEffect,
  type WorkEffect,
} from "#kernel/index.js";
import { awaitsProviderToolResult } from "#shared/provider-tool-history.js";

export type WorkEffectHandlers = {
  readonly [K in WorkEffect["kind"]]: (
    effect: Extract<WorkEffect, { readonly kind: K }>,
  ) => Promise<KernelEvent>;
};

export interface KernelRunObserver {
  onTransition?(
    previous: KernelState,
    event: KernelEvent,
    next: KernelState,
    effect: KernelEffect,
  ): void;
}

export interface RunKernelResult {
  readonly state: KernelState;
  readonly terminal: TerminalEffect;
}

export async function runKernel(
  initialState: KernelState,
  handlers: WorkEffectHandlers,
  readSnapshot: () => KernelSnapshot = () => initialState.snapshot,
  observer?: KernelRunObserver,
): Promise<RunKernelResult> {
  let current = initialState;
  let event: KernelEvent = { type: "step_entered" };
  let snapshot = current.snapshot;

  for (;;) {
    const step = advance(current, event, snapshot);
    observer?.onTransition?.(current, event, step.state, step.effect);
    current = step.state;
    if (isTerminalEffect(step.effect)) {
      return { state: current, terminal: step.effect };
    }
    const handler = handlers[step.effect.kind] as (effect: WorkEffect) => Promise<KernelEvent>;
    event = await handler(step.effect);
    snapshot = readSnapshot();
  }
}

const environment = process.env.NODE_ENV ?? "unknown";
const eveVersion = resolveInstalledPackageInfo().version;

export function createKernel(config: KernelConfig, observer?: KernelRunObserver): StepFn {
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
        const ctx: AlsContext | undefined = contextStorage.getStore();
        if (ctx === undefined) throw new Error("A session step runs inside its session's context.");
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
          runStep,
          session: current,
          setFrameworkTools: (names) => {
            frameworkTools = names;
          },
        });
        try {
          const result = await withUsageSink(publish, () =>
            driveKernel(runtime, store, input, generation, observer),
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
  observer?: KernelRunObserver,
): Promise<StepResult> {
  const mode =
    runtime.config.clearOnly === true
      ? "clear_only"
      : runtime.config.compactOnly === true
        ? "compact_only"
        : isReplyInput(store, input)
          ? "direct_reply"
          : "normal";
  const ending = mode === "normal" ? endingStepKeys(store.view()) : undefined;

  let stoppedResult: StepResult | undefined;
  let settledRuntime: Awaited<ReturnType<typeof settleRuntimeWork>>;
  let intake:
    | Extract<Awaited<ReturnType<typeof admitHumanInput>>, { readonly kind: "run" }>
    | undefined;
  let received: HarnessStepInput | undefined;
  let message: NonNullable<typeof intake>["message"];
  let decided: Awaited<ReturnType<typeof settleHumanInput>> | undefined;
  let turn: TurnInput | undefined;
  let deliveries: HarnessStepInput["deliveries"];

  const requireCodeModeProgram = (callId: string, continuationKind: string) => {
    if (continuationKind !== "code-mode") {
      throw new Error(`Unsupported kernel continuation kind "${continuationKind}" for ${callId}.`);
    }
    const program = programOf(store.view().turn, callId);
    if (program === undefined) {
      throw new Error(`Missing code-mode continuation for ${callId}.`);
    }
    return program;
  };

  const snapshot = (): KernelSnapshot => {
    const view = store.view();
    const session = store.session();
    const activeTurnId = activeTurnIdOf(view.projection);
    const program = runnableProgram(view.turn, activeTurnId);
    const seenCallIds = new Set<string>();
    const continuations = [
      ...(program === undefined
        ? []
        : [{ callId: program.callId, kind: "code-mode", onSteer: "cancel" as const, version: 1 }]),
      ...(view.turn.continuations ?? [])
        .filter((entry) => entry.kind !== "code-mode")
        .map(({ callId, kind, onSteer, version, waiting }) => ({
          callId,
          kind,
          onSteer,
          version,
          ...(waiting !== undefined && { waiting }),
        })),
      ...(activeTurnId === undefined ? [] : workflowToolContinuations(session.state, activeTurnId)),
    ].filter((entry) => {
      if (seenCallIds.has(entry.callId)) return false;
      seenCallIds.add(entry.callId);
      return true;
    });
    return {
      activeTurnId,
      awaitsProviderToolResult: awaitsProviderToolResult(session.history),
      blocked: isSessionBlocked(view, session.state),
      continuations,
      endingStepCommitted: ending !== undefined && committedEndingStep(view, ending),
      hasQueuedClientContext: readClientContext(view.turn.queued) !== undefined,
      hasQueuedTurnInput: hasQueuedTurnInput(view),
      queuedMessagePresent: view.turn.queued?.message !== undefined,
      workingTaskIds: runtime.hostPorts.backgroundTasks.workingTaskIds(session),
    };
  };

  const handlers: WorkEffectHandlers = {
    async settle_runtime_work() {
      settledRuntime = await settleRuntimeWork(runtime, store, input);
      if (settledRuntime !== undefined) await store.apply(openDeferredApprovals(store.view()));
      return {
        ended: settledRuntime === undefined,
        endsTurn: settledRuntime?.endsTurn ?? false,
        type: "runtime_settled",
        waited: settledRuntime?.waited ?? false,
      };
    },
    async admit_human_input(effect) {
      const admitted = await admitHumanInput(runtime, store, settledRuntime?.input, {
        takeQueued: effect.takeQueued,
      });
      if (admitted.kind === "stop") {
        stoppedResult = admitted.result;
        return {
          consumedMessage: false,
          opensTurn: false,
          stopped: true,
          type: "human_input_admitted",
        };
      }
      intake = admitted;
      received = admitted.input;
      message = admitted.message;
      return {
        consumedMessage: admitted.consumedMessage,
        opensTurn: admitted.opensTurn,
        stopped: false,
        type: "human_input_admitted",
      };
    },
    async settle_human_input() {
      decided = await settleHumanInput(runtime, store, intake!);
      return {
        approvedCount: decided.approved.length,
        settledApprovals: decided.settledApprovals,
        type: "human_input_settled",
      };
    },
    async prepare_turn_input(effect) {
      if (effect.queueTurnInputFirst) {
        await store.apply(queueInput(store.view(), turnInputOnly(received)));
        received = withoutTurnInput(received);
        message = undefined;
      }
      turn = await prepareTurnInput(store, received, { consumedMessage: intake!.consumedMessage });
      deliveries = deliveriesOf(input, received);
      return {
        hasDeliveries: deliveries !== undefined,
        hasTurnMessages: turn.messages.length > 0,
        type: "turn_input_prepared",
      };
    },
    async open_turn() {
      const failed = await openTurn(runtime, store, {
        deliveries,
        input: [...turn!.ephemeral, ...turn!.messages],
        message,
      });
      if (failed !== undefined) stoppedResult = failed;
      return { failed: failed !== undefined, type: "turn_opened" };
    },
    async join_deliveries() {
      if (deliveries !== undefined) await store.apply(join(store.view(), { deliveries }));
      return { failed: false, type: "turn_opened" };
    },
    async check_hook_failure() {
      const failed = await failTurnForEffect(runtime, store);
      if (failed !== undefined) stoppedResult = failed;
      return { failed: failed !== undefined, type: "hook_checked" };
    },
    async apply_human_decisions() {
      const stopped = await applyHumanDecisions(runtime, store, decided!);
      if (stopped !== undefined) stoppedResult = stopped;
      return { stopped: stopped !== undefined, type: "human_decisions_applied" };
    },
    async cancel_continuation(effect) {
      await stopProgram(
        runtime,
        store,
        requireCodeModeProgram(effect.callId, effect.continuationKind),
      );
      return { type: "continuation_cancelled" };
    },
  };

  const { terminal } = await runKernel(
    initialKernelState(mode, snapshot()),
    handlers,
    snapshot,
    observer,
  );

  switch (terminal.kind) {
    case "clear_context": {
      const delivery = controlDeliveryFor(store.view(), runtime.config.controlDelivery);
      await store.apply(controlled(delivery, "clear", (cause) => clear(store.view(), { cause })));
      return {
        next: null,
        session: runtime.hostPorts.backgroundTasks.clearTaskResults(store.session()),
      };
    }
    case "compact_history":
      return await compactHistory(runtime, store);
    case "direct_reply":
      return await replyDirectly(runtime, store, input!);
    case "resume_continuation":
      return await runProgramStep(
        runtime,
        store,
        requireCodeModeProgram(terminal.callId, terminal.continuationKind),
      );
    case "call_model": {
      let modelTurn = turn!;
      if (terminal.takeQueuedClientContext) {
        const view = store.view();
        const queued = readClientContext(view.turn.queued);
        if (queued !== undefined) {
          await store.apply(clearQueuedClientContext(view));
          modelTurn = {
            ...modelTurn,
            clientContext:
              modelTurn.clientContext === undefined
                ? queued
                : [...queued, ...modelTurn.clientContext],
          };
        }
      }
      return await runModelStep(runtime, store, {
        generation,
        onResponse: (response) => handleStepResult(runtime, store, response),
        turn: modelTurn,
      });
    }
    case "park":
      if (terminal.queueTurnInputFirst) {
        await store.apply(queueInput(store.view(), turnInputOnly(received)));
        received = withoutTurnInput(received);
      }
      if (terminal.queueCompactInput) {
        await store.apply(queueInput(store.view(), compactInput(received)));
      }
      return parkSession(runtime, store, terminal.wakeAt);
    case "yield_queued":
      await store.apply(
        queueInput(
          store.view(),
          turnInputOnly(received && { ...received, message: turn?.message }),
        ),
      );
      return { next: runtime.runStep, session: store.session() };
    case "hold":
      return {
        held: { kind: "tasks", taskIds: [...terminal.taskIds] },
        next: null,
        session: store.session(),
      };
    case "settle_turn":
      return await settleTurn(runtime, store, { stepOutput: null });
    case "done":
      return stoppedResult ?? { next: null, session: store.session() };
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
