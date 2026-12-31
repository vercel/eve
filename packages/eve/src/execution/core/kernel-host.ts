import { activeTurnIdOf } from "#protocol/session-projection.js";
import type { AlsContext } from "#context/container.js";
import { AuthKey, SteeredByKey } from "#context/keys.js";
import { runOutsideWorkflowStep } from "#context/workflow-step.js";
import { evaluateSteerWork, hasSteerWorkStage } from "#definitions/harness/stack.js";
import { ContinuationWakesKey, inspectContinuations } from "#execution/core/continuation-driver.js";
import { runNextStage } from "#execution/core/harness-next.js";
import { CoreHostKey, hostOf, withCoreHost, type HostPorts } from "#context/core-host.js";
import { SignInCompletedKey } from "#harness/authorization.js";
import { signInAttemptKey, signInFailureDetails } from "#harness/hitl/sign-ins.js";
import {
  HitlHandlersRequiredError,
  resolveHitlHandlers,
  type HumanDecisions,
  type HumanInputIntake,
} from "#execution/core/hitl-handlers.js";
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
  workingTaskIdsOf,
} from "#execution/core/step-session.js";
import { GenerationSteering } from "#harness/generation-steering.js";
import {
  clearQueuedInput,
  compactInput,
  queueInput,
  turnInputOnly,
  withoutTurnInput,
} from "#harness/hitl/index.js";
import { coalesceTurnInputs } from "#harness/messages.js";
import { eventsOf } from "#harness/publication.js";
import type { Publish } from "#harness/session-machine/commit.js";
import { saveProjection, stepProjection } from "#harness/session-machine/current.js";
import {
  clear,
  clearQueuedClientContext,
  controlDeliveryFor,
  controlled,
  join,
  settle,
  signInsSettledCommit,
} from "#harness/session-machine/transitions.js";
import { committedEndingStep, endingStepKeys } from "#harness/session-machine/view.js";
import type { KernelConfig } from "#execution/core/step-wait.js";
import type { HarnessStepInput, StepFn, StepInstrumentation, StepResult } from "#harness/types.js";
import { withUsageSink } from "#harness/usage-sink.js";
import {
  attachClientContext,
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
import {
  earliestWakeAt,
  isRunnableContinuation,
  type ContinuationSteerPolicy,
  type ToolContinuation,
} from "#kernel/continuation.js";
import { principalOf } from "#kernel/principal.js";
import { dueContinuations } from "#kernel/wait.js";
import { awaitsProviderToolResult } from "#shared/provider-tool-history.js";

const EMPTY_HOST_PORTS: HostPorts = {};
const MAX_WORKING_TASKS = 32;

class MissingContinuationDriverError extends Error {
  constructor(kind: string, callId: string) {
    super(`No continuation driver is registered for kind "${kind}" (tool call "${callId}").`);
    this.name = "MissingContinuationDriverError";
  }
}

export async function clearSession(runtime: StepRuntime, store: SessionStore): Promise<StepResult> {
  const detached = [...(store.view().turn.detached ?? [])];
  const preservedDetached: ToolContinuation[] = [];
  for (const entry of detached) {
    const driver = runtime.config.continuations?.find((d) => d.kind === entry.kind);
    if (driver?.terminate !== undefined) {
      const terminated = await driver.terminate(runtime, store, entry.callId);
      if (!terminated) {
        const latest = store.view().turn.detached?.find((d) => d.callId === entry.callId);
        preservedDetached.push(latest ?? entry);
      }
    } else if (driver !== undefined) {
      await driver.cancel(runtime, store, entry.callId);
    } else {
      preservedDetached.push(entry);
    }
  }
  const delivery = controlDeliveryFor(store.view(), runtime.config.controlDelivery);
  const clearing = controlled(delivery, "clear", (cause) =>
    clear(store.view(), {
      cause,
      ...(preservedDetached.length > 0 && { preservedDetached }),
    }),
  );
  const authorization =
    runtime.hostPorts.auth?.authorization ?? hostOf(runtime.ctx).auth?.authorization;
  await authorization?.settleEndingSignIns(
    runtime.ctx,
    store.session().sessionId,
    store.view().projection.view,
    clearing.events,
  );
  await store.apply(clearing);
  return {
    outcome: { kind: "idle" },
    session: store.session(),
  };
}

export function createKernel(inputConfig: KernelConfig): StepFn {
  const hitl = resolveHitlHandlers({
    continuations: inputConfig.continuations,
    harness: inputConfig.harness,
    hitl: inputConfig.hitl,
  });
  const config: KernelConfig = hitl === inputConfig.hitl ? inputConfig : { ...inputConfig, hitl };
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
        const previousCoreHost = ctx.get(CoreHostKey);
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
        const completionChallenges = config.signInCompletions?.challenges ?? [];
        const previousSignInCompleted = ctx.get(SignInCompletedKey);
        if (completionChallenges.length > 0) {
          const reported = new Map<string, Promise<void>>();
          ctx.setVirtualContext(SignInCompletedKey, async (result, failure) => {
            if (result.attemptId === undefined) {
              await previousSignInCompleted?.(result, failure);
              return;
            }
            const challenge = completionChallenges.find(
              ({ attemptId }) => attemptId === result.attemptId,
            );
            if (challenge === undefined) {
              await previousSignInCompleted?.(result, failure);
              return;
            }
            const key = signInAttemptKey(challenge);
            let pending = reported.get(key);
            if (pending === undefined) {
              pending = (async () => {
                const commit = signInsSettledCommit(
                  store.view(),
                  [challenge],
                  failure === undefined ? undefined : signInFailureDetails(failure),
                );
                if (commit !== undefined) await store.publish(commit);
              })();
              reported.set(key, pending);
            }
            await pending;
          });
        }
        try {
          const result = await runOutsideWorkflowStep(() =>
            withUsageSink(ctx, publish, () => driveKernel(runtime, store, input, generation)),
          );
          return { ...result, session: saveProjection(result.session, live.read()) };
        } finally {
          if (previousCoreHost === undefined) ctx.delete(CoreHostKey);
          else ctx.setVirtualContext(CoreHostKey, previousCoreHost);
          if (completionChallenges.length > 0) {
            if (previousSignInCompleted === undefined) ctx.delete(SignInCompletedKey);
            else ctx.setVirtualContext(SignInCompletedKey, previousSignInCompleted);
          }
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
    return withCoreHost(config.hostPorts ?? EMPTY_HOST_PORTS, run);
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
  let resolvedSteerDecisions:
    | Record<
        string,
        { readonly action: ContinuationSteerPolicy; readonly fallback: "keep" | "cancel" }
      >
    | undefined;
  const resolveSteerActions = async (
    steered: boolean,
    incoming?: HarnessStepInput,
  ): Promise<Record<string, ContinuationSteerPolicy> | undefined> => {
    if (!steered) return undefined;
    const view = store.view();
    const activeTurnId = activeTurnIdOf(view.projection);
    const nowMs = runtime.config.now?.() ?? Date.now();
    const continuations = dueContinuations(
      inspectContinuations(runtime, store, activeTurnId),
      nowMs,
    );
    const foreground = continuations.filter((c) => c.detached !== true);
    if (foreground.length === 0) return undefined;
    const hasHook = hasSteerWorkStage(runtime.config.harness);
    if (!hasHook && !foreground.some((c) => c.onSteer === "background")) return undefined;
    const cached = resolvedSteerDecisions ?? {};
    const actions: Record<string, ContinuationSteerPolicy> = {};
    const turnCallerAuth = runtime.ctx.get(AuthKey) ?? null;
    const incomingHasTurn = hasWakingTurnInput(incoming);
    const queuedHasTurn = hasWakingTurnInput(view.turn.queued);
    const explicitAuth =
      incomingHasTurn && incoming?.auth !== undefined
        ? incoming.auth
        : queuedHasTurn && view.turn.queued?.auth !== undefined
          ? view.turn.queued.auth
          : incoming?.auth !== undefined
            ? incoming.auth
            : input?.auth;
    const candidateSteeredBy = [
      ...(incoming?.steeredBy ?? []),
      ...(view.turn.queued?.steeredBy ?? []),
      ...(runtime.ctx.get(SteeredByKey) ?? []),
    ];
    const crossPrincipalSteerer = candidateSteeredBy.find(
      (entry) => principalOf(entry) !== principalOf(turnCallerAuth),
    );
    const incomingAuth =
      explicitAuth !== undefined && principalOf(explicitAuth) !== principalOf(turnCallerAuth)
        ? explicitAuth
        : crossPrincipalSteerer !== undefined
          ? crossPrincipalSteerer
          : (explicitAuth ?? turnCallerAuth);
    const isCrossPrincipal = principalOf(incomingAuth) !== principalOf(turnCallerAuth);
    let workingTaskCount = workingTaskIdsOf(runtime, store).length;
    for (const c of foreground) {
      if (Object.hasOwn(cached, c.callId)) {
        const entry = cached[c.callId]!;
        if (entry.action === "background") {
          if (workingTaskCount < MAX_WORKING_TASKS) {
            actions[c.callId] = "background";
            workingTaskCount += 1;
          } else {
            actions[c.callId] = entry.fallback;
            cached[c.callId] = { action: entry.fallback, fallback: entry.fallback };
          }
        } else {
          actions[c.callId] = entry.action;
        }
        continue;
      }
      const defaultAction: "keep" | "cancel" = c.onSteer === "keep" ? "keep" : "cancel";
      const toolName =
        view.turn.batches.find((b) => Object.hasOwn(b.work, c.callId))?.work[c.callId]?.call
          .toolName ??
        c.task?.toolName ??
        c.kind;
      const canBackground =
        c.canBackground === true &&
        runtime.config.continuations?.find((entry) => entry.kind === c.kind)?.detach !== undefined;
      const decision = hasHook
        ? await evaluateSteerWork(
            runtime.config.harness,
            {
              callId: c.callId,
              canBackground,
              ...(c.startedAtMs !== undefined && {
                elapsedMs: Math.max(0, nowMs - c.startedAtMs),
              }),
              incomingAuth,
              isCrossPrincipal,
              kind: c.kind === "workflow-tool" ? "workflow" : "resumable",
              toolName,
              workingTaskCount,
            },
            defaultAction,
          )
        : c.onSteer;
      if (decision === "keep" || decision === "cancel") {
        actions[c.callId] = decision;
        cached[c.callId] = { action: decision, fallback: defaultAction };
      } else {
        const fallback = typeof decision === "object" ? decision.fallback : defaultAction;
        if (canBackground && workingTaskCount < MAX_WORKING_TASKS) {
          actions[c.callId] = "background";
          cached[c.callId] = { action: "background", fallback };
          workingTaskCount += 1;
        } else {
          actions[c.callId] = fallback;
          cached[c.callId] = { action: fallback, fallback };
        }
      }
    }
    resolvedSteerDecisions = cached;
    return actions;
  };
  const snapshot = (
    hasQueued = false,
    steerActions?: Readonly<Record<string, ContinuationSteerPolicy>>,
  ): KernelSnapshot => {
    const view = store.view();
    const session = store.session();
    const activeTurnId = activeTurnIdOf(view.projection);
    return {
      activeTurnId,
      awaitsProviderToolResult: awaitsProviderToolResult(session.history),
      blocked:
        waitOf(runtime, store, {
          hasQueuedTurnInput: hasQueued,
          ...(steerActions && { steerActions }),
        }).kind === "waiting",
      continuations: dueContinuations(
        inspectContinuations(runtime, store, activeTurnId),
        runtime.config.now?.() ?? Date.now(),
      ),
      endingStepCommitted: committedEndingStep(view, ending),
      hasQueuedClientContext: hasEphemeralClientContext(view.turn.queued),
      hasQueuedTurnInput: hasQueuedTurnInput(view),
      queuedMessagePresent: view.turn.queued?.message !== undefined,
      ...(steerActions !== undefined && { steerActions }),
      workingTaskIds: workingTaskIdsOf(runtime, store),
    };
  };
  const idle = (): StepResult => ({ outcome: { kind: "idle" }, session: store.session() });

  const wakes = input?.continuationWakes;
  let stepInput = input;
  if (wakes !== undefined && wakes.length > 0) {
    const existing = runtime.ctx.get(ContinuationWakesKey);
    runtime.ctx.setVirtualContext(
      ContinuationWakesKey,
      existing !== undefined ? [...existing, ...wakes] : [...wakes],
    );
    const { continuationWakes: _wakes, ...rest } = input!;
    stepInput = Object.keys(rest).length === 0 ? undefined : rest;
  }

  const runtimeWork = await settleRuntimeWork(runtime, store, stepInput);
  if (runtimeWork === undefined) return idle();
  const hitl = resolveHitlHandlers(runtime.config);
  const intake =
    hitl !== undefined
      ? await hitl.admitHumanInput(runtime, store, runtimeWork.input, {
          takeQueued: !runtimeWork.waited,
        })
      : await admitBareInput(runtime, store, runtimeWork.input, {
          takeQueued: !runtimeWork.waited,
        });
  if (intake.kind === "stop") return intake.result;
  let received = intake.input;
  let message = intake.message;
  const earlySteerActions =
    intake.steer && store.view().turn.batches.some((b) => b.owner !== undefined)
      ? await resolveSteerActions(true, received)
      : undefined;
  const preserveBatchOwners =
    earlySteerActions === undefined
      ? undefined
      : new Set(
          Object.entries(earlySteerActions)
            .filter(([, policy]) => policy === "background" || policy === "keep")
            .map(([id]) => id),
        );
  const decided: HumanDecisions =
    hitl !== undefined
      ? await hitl.settleHumanInput(
          runtime,
          store,
          intake,
          preserveBatchOwners !== undefined && preserveBatchOwners.size > 0
            ? { preserveBatchOwners }
            : undefined,
        )
      : { approved: [], settledApprovals: false };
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
  const hasWaking = hasWakingTurnInput(received) || hasQueuedTurnInput(store.view());
  const preSteerActions = await resolveSteerActions(hasWaking, received);
  const beforeTurn = snapshot(hasWaking, preSteerActions);
  if (!decided.settledApprovals && parksBeforeTurn(beforeTurn, decided.approved.length)) {
    await store.apply(queueInput(store.view(), compactInput(received)));
    return parkSession(runtime, store, earliestWakeAt(beforeTurn.continuations), preSteerActions);
  }
  const turn = await prepareTurnInput(store, received, {
    attachments: runtime.hostPorts.host.attachments,
    consumedMessage: intake.consumedMessage,
    ctx: runtime.ctx,
  });
  const deliveries = deliveriesOf(input, received);
  const driverFor = (kind: string, callId: string) => {
    const driver = runtime.config.continuations?.find((entry) => entry.kind === kind);
    if (driver === undefined) throw new MissingContinuationDriverError(kind, callId);
    return driver;
  };
  if (intake.opensTurn) {
    const turnMetadata = received?.metadata ?? input?.metadata;
    const failed = await openTurn(runtime, store, {
      deliveries,
      input: [...turn.ephemeral, ...turn.messages],
      message,
      ...(turnMetadata !== undefined && { metadata: turnMetadata }),
    });
    if (failed !== undefined) return failed;
  } else {
    if (deliveries !== undefined) await store.apply(join(store.view(), { deliveries }));
    if (activeTurnIdOf(store.view().projection) === undefined) {
      const detached = snapshot().continuations.find(
        (entry) => entry.detached === true && isRunnableContinuation(entry),
      );
      return detached
        ? await driverFor(detached.kind, detached.callId).resume(runtime, store, detached.callId)
        : idle();
    }
  }
  const stopped =
    (await failTurnForEffect(runtime, store)) ??
    (hitl !== undefined
      ? await hitl.applyHumanDecisions(runtime, store, decided)
      : store.view().turn.batches.length > 0
        ? (await store.apply(settle(store.view(), { results: [] }, runtime.config.continuations)),
          undefined)
        : undefined);
  if (stopped !== undefined) return stopped;

  const step = { hasTurnMessages: turn.messages.length > 0, runtimeEndsTurn: runtimeWork.endsTurn };
  const steered = step.hasTurnMessages || store.view().turn.queued?.message !== undefined;
  const steerActions = await resolveSteerActions(steered, received);
  let next = decideNext(snapshot(false, steerActions), step);
  while (next.kind === "cancel_continuation" || next.kind === "detach_continuation") {
    const driver = driverFor(next.continuationKind, next.callId);
    if (next.kind === "detach_continuation") {
      if (driver.detach !== undefined) await driver.detach(runtime, store, next.callId);
      else await driver.cancel(runtime, store, next.callId);
    } else {
      await driver.cancel(runtime, store, next.callId);
    }
    if (steerActions !== undefined) steerActions[next.callId] = "keep";
    next = decideNext(snapshot(false, steerActions), step);
  }
  const explicitTaskWake =
    next.kind === "resume_continuation" || next.kind === "park"
      ? false
      : consumeTaskWake(runtime, store);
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
  const requeueClientContext = async () => {
    if (turn.clientContext !== undefined && turn.clientContext.length > 0) {
      await store.apply(queueInput(store.view(), attachClientContext({}, turn.clientContext)));
    }
  };
  switch (next.kind) {
    case "resume_continuation": {
      if (decided.settledApprovals && next.continuationKind === "workflow-tool") {
        if (next.requeueTurnInput) await requeue();
        else await requeueClientContext();
        return { outcome: { kind: "continue" }, session: store.session() };
      }
      const driver = driverFor(next.continuationKind, next.callId);
      if (next.requeueTurnInput) await requeue();
      else await requeueClientContext();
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
      if (step.hasTurnMessages) await requeue();
      else await requeueClientContext();
      return parkSession(runtime, store, next.wakeAt, steerActions);
    case "yield_queued":
      await requeue();
      return { outcome: { kind: "continue" }, session: store.session() };
    case "hold":
      return await runNext(() => ({ wait: "tasks" }), nextReason ?? "model");
    case "settle_turn":
      return await runNext(() => ({ settle: {} }), nextReason ?? "model");
  }
}

async function admitBareInput(
  runtime: StepRuntime,
  store: SessionStore,
  input: HarnessStepInput | undefined,
  options: { readonly takeQueued: boolean },
): Promise<HumanInputIntake> {
  const prior = options.takeQueued ? store.view().turn.queued : undefined;
  if (prior !== undefined) await store.apply(clearQueuedInput(store.view()));
  const merged =
    prior === undefined ? input : input === undefined ? prior : coalesceTurnInputs(prior, input);
  const view = store.view();
  const reason = merged?.answers?.length
    ? "human interaction responses"
    : merged?.authorizationCallbacks?.length ||
        runtime.config.signInCompletions?.challenges.length ||
        view.signIns.length
      ? "authorization sign-ins"
      : Object.keys(view.responders).length ||
          Object.values(view.projection.view.interactions).some((row) => row.status === "open") ||
          view.turn.batches.some((b) =>
            Object.values(b.work).some(
              (w) => w.phase.kind === "awaiting_approval" || w.phase.kind === "awaiting_sign_in",
            ),
          )
        ? "interactive approvals or prompts"
        : undefined;
  if (reason !== undefined) throw new HitlHandlersRequiredError(reason);
  return {
    consumedMessage: false,
    input: merged,
    kind: "run",
    message: merged?.message,
    opensTurn:
      merged !== undefined && (merged.message !== undefined || (merged.context?.length ?? 0) > 0),
    steer: merged?.message !== undefined,
  };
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
