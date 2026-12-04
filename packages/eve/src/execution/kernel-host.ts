import { activeTurnIdOf } from "#protocol/session-projection.js";
import { type AlsContext, contextStorage } from "#context/container.js";
import { runProgramStep, stopProgram } from "#execution/code-mode/program-step.js";
import { compactHistory } from "#execution/compaction/step.js";
import { runModelStep } from "#execution/model-port/call/run.js";
import { workingTaskIds } from "#execution/tasks/model-step.js";
import { readTaskTable, takeTaskResults, writeTaskTable } from "#execution/tasks/table.js";
import { GenerationSteering } from "#harness/generation-steering.js";
import {
  admitHumanInput,
  applyHumanDecisions,
  compactInput,
  openDeferredApprovals,
  queueInput,
  settleHumanInput,
  turnInputOnly,
  withoutTurnInput,
} from "#harness/hitl/index.js";
import { eventsOf } from "#harness/publication.js";
import type { Publish } from "#harness/session-machine/commit.js";
import {
  saveProjection,
  stepProjection,
  type StepProjection,
} from "#harness/session-machine/current.js";
import { runnableProgram } from "#harness/session-machine/programs.js";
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
import { settleTurn } from "#harness/step/after-model.js";
import { createStep, failTurnForEffect, openTurn, type Step } from "#harness/step/context.js";
import { prepareTurnInput, settleRuntimeWork, type TurnInput } from "#harness/step/intake.js";
import { blocked, hasQueuedTurnInput, park } from "#harness/step/park.js";
import type {
  HarnessSession,
  HarnessStepInput,
  KernelConfig,
  StepFn,
  StepResult,
} from "#harness/types.js";
import { resolveInstalledPackageInfo } from "#internal/application/package.js";
import { readClientContext } from "#internal/client-context.js";
import {
  composeHandlers,
  initialKernelState,
  runKernel,
  type KernelRunObserver,
  type KernelSnapshot,
  type WorkEffectHandlers,
} from "#kernel/index.js";
import { awaitsProviderToolResult } from "#shared/provider-tool-history.js";
import { withUsageSink } from "#harness/usage-sink.js";

const environment = process.env.NODE_ENV ?? "unknown";
const eveVersion = resolveInstalledPackageInfo().version;

export interface ExecutionKernelOptions {
  readonly handlerOverrides?: Partial<WorkEffectHandlers>;
  readonly observer?: KernelRunObserver;
}

export function createKernel(config: KernelConfig, options?: ExecutionKernelOptions): StepFn {
  config.instrumentation?.installAiSdkWarningLogger();

  async function runStep(
    initialSession: Readonly<Parameters<StepFn>[0]>,
    input?: HarnessStepInput,
  ): Promise<StepResult> {
    const executeStep = async (scope?: Step["instrumentation"]) => {
      const current = scope?.session ?? initialSession;
      const ctx = contextStorage.getStore();
      if (ctx === undefined) throw new Error("A session step runs inside its session's context.");
      const live = stepProjection(ctx, current.state);
      const generation = new GenerationSteering({
        abortSignal: config.abortSignal,
        steeringSignal: config.steeringSignal,
        outputStarted: turnPosition(live.read()).assistantOutputStarted,
      });
      try {
        const result = await executeStepBody(ctx, current, generation, live, input, scope);
        return { ...result, session: saveProjection(result.session, live.read()) };
      } finally {
        generation.dispose();
      }
    };
    return (
      config.instrumentation?.runStep(
        { environment, eveVersion, hasInput: hasStepInput(input), session: initialSession },
        executeStep,
      ) ?? executeStep()
    );
  }

  async function executeStepBody(
    ctx: AlsContext,
    initialSession: HarnessSession,
    generation: GenerationSteering,
    live: StepProjection,
    input: HarnessStepInput | undefined,
    instrumentation: Step["instrumentation"],
  ): Promise<StepResult> {
    const emit =
      instrumentation?.createHandleEvent({
        isFrameworkTool: (name) => step.frameworkToolNames.has(name),
        handleEvent: config.handleEvent,
      }) ?? config.handleEvent;
    const publish: Publish = async (publication, messages) => {
      const events = eventsOf(publication);
      for (const event of events) generation.beforeEvent(event);
      if (emit !== undefined) await emit(publication, messages);
      if (emit === undefined) live.record(publication);
    };
    const step = createStep({
      config,
      ctx,
      emit,
      instrumentation,
      live,
      publish,
      runStep,
      session: initialSession,
    });

    return await withUsageSink(publish, () => driveKernel(step, input, generation, options));
  }

  return runStep;
}

async function driveKernel(
  step: Step,
  input: HarnessStepInput | undefined,
  generation: GenerationSteering,
  options?: ExecutionKernelOptions,
): Promise<StepResult> {
  const mode =
    step.config.clearOnly === true
      ? "clear_only"
      : step.config.compactOnly === true
        ? "compact_only"
        : "normal";
  const ending = mode === "normal" ? endingStepKeys(step.view()) : undefined;

  let finalResult: StepResult | undefined;
  let runtime: Awaited<ReturnType<typeof settleRuntimeWork>>;
  let intake:
    | Extract<Awaited<ReturnType<typeof admitHumanInput>>, { readonly kind: "run" }>
    | undefined;
  let received: HarnessStepInput | undefined;
  let message: NonNullable<typeof intake>["message"];
  let decided: Awaited<ReturnType<typeof settleHumanInput>> | undefined;
  let turn: TurnInput | undefined;
  let deliveries: HarnessStepInput["deliveries"];

  const snapshot = (): KernelSnapshot => {
    const view = step.view();
    const activeTurnId = activeTurnIdOf(view.projection);
    const program = runnableProgram(view.turn, activeTurnId);
    return {
      activeTurnId,
      awaitsProviderToolResult: awaitsProviderToolResult(step.session.history),
      blocked: blocked(view, step.session.state),
      endingStepCommitted: ending !== undefined && committedEndingStep(view, ending),
      hasQueuedClientContext: readClientContext(view.turn.queued) !== undefined,
      hasQueuedTurnInput: hasQueuedTurnInput(view),
      queuedMessagePresent: view.turn.queued?.message !== undefined,
      runnableProgramId: program?.callId,
      workingTaskIds: workingTaskIds(step.session),
    };
  };

  const baseHandlers: WorkEffectHandlers = {
    async clear_context() {
      const delivery = controlDeliveryFor(step.view(), step.config.controlDelivery);
      await step.apply(controlled(delivery, "clear", (cause) => clear(step.view(), { cause })));
      const unread = takeTaskResults(readTaskTable(step.session.state)).table;
      finalResult = { next: null, session: writeTaskTable(step.session, unread) };
      return { type: "context_cleared" };
    },

    async compact_history() {
      finalResult = await compactHistory(step);
      return { type: "history_compacted" };
    },

    async settle_runtime_work() {
      runtime = await settleRuntimeWork(step, input);
      if (runtime === undefined) {
        finalResult = { next: null, session: step.session };
        return {
          ended: true,
          endsTurn: false,
          snapshot: snapshot(),
          type: "runtime_settled",
          waited: false,
        };
      }
      await step.apply(openDeferredApprovals(step.view()));
      return {
        ended: false,
        endsTurn: runtime.endsTurn,
        snapshot: snapshot(),
        type: "runtime_settled",
        waited: runtime.waited,
      };
    },

    async admit_human_input(effect) {
      const admitted = await admitHumanInput(step, runtime?.input, {
        takeQueued: effect.takeQueued,
      });
      if (admitted.kind === "stop") {
        finalResult = admitted.result;
        return {
          consumedMessage: false,
          opensTurn: false,
          snapshot: snapshot(),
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
        snapshot: snapshot(),
        stopped: false,
        type: "human_input_admitted",
      };
    },

    async settle_human_input() {
      decided = await settleHumanInput(step, intake!);
      return {
        approvedCount: decided.approved.length,
        settledApprovals: decided.settledApprovals,
        snapshot: snapshot(),
        type: "human_input_settled",
      };
    },

    async prepare_turn_input(effect) {
      if (effect.queueTurnInputFirst) {
        await step.apply(queueInput(step.view(), turnInputOnly(received)));
        received = withoutTurnInput(received);
        message = undefined;
      }
      turn = await prepareTurnInput(step, received, {
        consumedMessage: intake!.consumedMessage,
      });
      deliveries = deliveriesOf(input, received);
      return {
        hasDeliveries: deliveries !== undefined,
        hasTurnMessages: turn.messages.length > 0,
        snapshot: snapshot(),
        type: "turn_input_prepared",
      };
    },

    async open_turn() {
      const failed = await openTurn(step, {
        deliveries,
        input: [...turn!.ephemeral, ...turn!.messages],
        message,
      });
      if (failed !== undefined) finalResult = failed;
      return { failed: failed !== undefined, snapshot: snapshot(), type: "turn_opened" };
    },

    async join_deliveries() {
      if (deliveries !== undefined) await step.apply(join(step.view(), { deliveries }));
      return { failed: false, snapshot: snapshot(), type: "turn_opened" };
    },

    async check_hook_failure() {
      const hookFailure = await failTurnForEffect(step);
      if (hookFailure !== undefined) finalResult = hookFailure;
      return { failed: hookFailure !== undefined, snapshot: snapshot(), type: "hook_checked" };
    },

    async apply_human_decisions() {
      const stopped = await applyHumanDecisions(step, decided!);
      if (stopped !== undefined) finalResult = stopped;
      return {
        snapshot: snapshot(),
        stopped: stopped !== undefined,
        type: "human_decisions_applied",
      };
    },

    async run_program() {
      const program = runnableProgram(step.view().turn, activeTurnIdOf(step.view().projection))!;
      finalResult = await runProgramStep(step, program);
      return { type: "program_completed" };
    },

    async stop_program() {
      const program = runnableProgram(step.view().turn, activeTurnIdOf(step.view().projection))!;
      await stopProgram(step, program);
      return { snapshot: snapshot(), type: "program_stopped" };
    },

    async take_queued_client_context() {
      const view = step.view();
      const queued = readClientContext(view.turn.queued);
      if (queued !== undefined) {
        await step.apply(clearQueuedClientContext(view));
        turn = {
          ...turn!,
          clientContext:
            turn!.clientContext === undefined ? queued : [...queued, ...turn!.clientContext],
        };
      }
      return { type: "client_context_taken" };
    },

    async call_model() {
      finalResult = await runModelStep(step, { generation, turn: turn! });
      return { type: "model_completed" };
    },
  };

  const handlers =
    options?.handlerOverrides === undefined
      ? baseHandlers
      : composeHandlers(baseHandlers, options.handlerOverrides);

  const { terminal } = await runKernel(initialKernelState(mode), handlers, options?.observer);

  switch (terminal.kind) {
    case "done":
      return finalResult ?? { next: null, session: step.session };
    case "park":
      if (terminal.queueTurnInputFirst) {
        await step.apply(queueInput(step.view(), turnInputOnly(received)));
        received = withoutTurnInput(received);
      }
      if (terminal.queueCompactInput) {
        await step.apply(queueInput(step.view(), compactInput(received)));
      }
      return await park(step);
    case "yield_queued": {
      const prepared = received && { ...received, message: turn?.message };
      await step.apply(queueInput(step.view(), turnInputOnly(prepared)));
      return { next: step.runStep, session: step.session };
    }
    case "hold":
      return {
        held: { kind: "tasks", taskIds: [...terminal.taskIds] },
        next: null,
        session: step.session,
      };
    case "settle_turn":
      return await settleTurn(step, { stepOutput: null });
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

function hasStepInput(input: HarnessStepInput | undefined): boolean {
  if (input === undefined) return false;
  return input.message !== undefined || (input.answers?.length ?? 0) > 0;
}
