import {
  ContextContainer,
  contextStorage,
  runWithIsolatedAsyncContext,
} from "#context/container.js";
import { BUNDLE_CONTEXT_KEY_NAME, SESSION_AGENT_CONTEXT_KEY_NAME } from "#context/key-names.js";
import { CapabilitiesKey, SessionIdKey, SessionKey } from "#context/keys.js";
import { runInReadOnlyState } from "#context/read-only-state.js";
import { deserializeContext, serializeContext } from "#context/serialize.js";
import { harnessContext } from "#definitions/harness/context.js";
import { EMPTY_TOOLS } from "#definitions/harness/stack.js";
import { compactHistory } from "#execution/compaction/control.js";
import type { ContinuationDriver } from "#execution/core/continuation-driver.js";
import { withCoreHost, type HostPorts } from "#context/core-host.js";
import { clearSession, createKernel } from "#execution/core/kernel-host.js";
import { runSlice } from "#execution/core/model-call-batching.js";
import { waitOf } from "#execution/core/step-session.js";
import { withToolStartCheckpoint } from "#execution/tool-port/call-executor.js";
import { createUserMessage, normalizeMessage, userContentOf } from "#harness/messages.js";
import {
  applyTransition,
  dropClosedRecords,
  sessionView,
  unchangedBy,
} from "#harness/session-machine/commit.js";
import {
  appliedSession,
  currentProjection,
  enterSessionProjection,
  foldPublication,
  recordAppliedSession,
  saveSessionProjection,
} from "#harness/session-machine/current.js";
import { admitDeliveries, endSession } from "#harness/session-machine/deliveries.js";
import { changeHistory } from "#harness/session-machine/history.js";
import {
  cancel,
  controlDeliveryFor,
  fail,
  interruptStartedCalls,
} from "#harness/session-machine/transitions.js";
import { turnPosition } from "#harness/session-machine/view.js";
import { isTurnCancellation } from "#harness/turn-cancellation.js";
import {
  MAX_TURN_INTERRUPTIONS,
  turnInterruptions,
  withTurnInterruptions,
} from "#kernel/session-state.js";
import { activeTurnIdOf } from "#protocol/session-projection.js";
import type {
  HarnessSession,
  HarnessStepInput,
  HarnessToolMap,
  KernelConfig,
  SessionPublication,
  StepOutcome,
} from "#harness/types.js";
import { createLogger } from "#context/logging.js";
import type { SessionEvent } from "#protocol/session-event.js";
import { SessionAgentKey } from "#runtime/sessions/session-agent-key.js";
import type { SessionAgent } from "#runtime/sessions/session-agent.js";
import type { SessionCapabilities } from "#shared/session-types.js";

const log = createLogger("execution.core-step");

const EMPTY_HOST_PORTS: HostPorts = {};

export type CoreStop = "cancel" | { readonly code: string; readonly message: string };

export type CoreControl = "clear" | "compact" | { readonly kind: "end"; readonly reason?: string };

export interface CoreSnapshot {
  readonly session: HarnessSession;
  readonly serializedContext: Record<string, unknown>;
  readonly react: (facts: readonly SessionEvent[]) => Promise<void>;
}

export interface CoreStepInput {
  readonly agent: SessionAgent;
  readonly resolveModel: KernelConfig["resolveModel"];
  readonly tools: HarnessToolMap;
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
    messages?: readonly import("ai").ModelMessage[],
  ) => Promise<void> | void;
  readonly checkpoint?: (snapshot: CoreSnapshot) => Promise<void>;
  readonly control?: CoreControl;
  readonly stop?: CoreStop;
  readonly now?: () => number;
  readonly maxSteps?: number;
  readonly priority?: "foreground" | "background";
}

export interface CoreStepResult extends CoreSnapshot {
  readonly outcome: StepOutcome;
  readonly stepsRun: number;
  readonly cancelled?: true;
}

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

export async function runCoreStep(input: CoreStepInput): Promise<CoreStepResult> {
  const hostPorts = input.hostPorts ?? EMPTY_HOST_PORTS;
  let inExecute = false;
  const execute = async (): Promise<CoreStepResult> => {
    const ctx = await hydrateCoreContext(input.serializedContext);
    ctx.set(SessionIdKey, input.session.sessionId);
    ctx.set(SessionAgentKey, input.agent);
    if (input.capabilities !== undefined) {
      ctx.set(CapabilitiesKey, input.capabilities);
    }
    ctx.setVirtualContext(SessionKey, {
      auth: { current: null, initiator: null },
      sessionId: input.session.sessionId,
    } as never);

    const publish = async (
      publication: SessionPublication,
      messages?: readonly import("ai").ModelMessage[],
    ) => {
      const materialized = foldPublication(ctx, publication);
      await input.onEvent?.(materialized, messages);
    };
    const snapshot = (session: HarnessSession): CoreSnapshot => ({
      react: (facts) =>
        reactTo(ctx, input.agent, facts, session.history, !inExecute, input.priority),
      serializedContext: serializeCoreContext(ctx),
      session: dropClosedRecords(saveSessionProjection(session, ctx), currentProjection(ctx)),
    });

    const kernelConfig: KernelConfig = {
      abortSignal: input.abortSignal,
      capabilities: input.capabilities,
      checkpoint:
        input.checkpoint === undefined
          ? undefined
          : (session) => input.checkpoint!(snapshot(session)),
      continuations: input.continuations,
      externalUsage: input.externalUsage,
      handleEvent: publish,
      hostPorts,
      now: input.now,
      resolveModel: input.resolveModel,
      sessionUsageLimit: input.agent.settings.limits?.sessionUsage,
      steeringSignal: input.steeringSignal,
      tools: input.tools,
    };
    const step = createKernel(kernelConfig);

    let session = input.session;
    let slice!: Awaited<ReturnType<typeof runSlice>>;
    let cancelled = false as boolean;

    await contextStorage.run(ctx, async () => {
      enterSessionProjection(ctx, session.state);
      const cancelContinuations = async (from: HarnessSession): Promise<HarnessSession> => {
        if (!input.continuations?.length) return from;
        const pending = sessionView(currentProjection(ctx), from.state).turn.continuations ?? [];
        if (pending.length === 0) return from;
        return (
          await createKernel({
            ...kernelConfig,
            control: async (runtime, store) => {
              for (const { callId, kind } of pending) {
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
      if (input.control !== undefined) {
        if (currentProjection(ctx).view.session.status === "ended") {
          slice = {
            outcome: { kind: "ended", output: undefined },
            session: saveSessionProjection(session, ctx),
            stepsRun: 0,
          };
          return;
        }
        if (typeof input.control === "object") {
          const current = await cancelContinuations(session);
          const projection = currentProjection(ctx);
          const view = sessionView(projection, current.state);
          const { reason } = input.control;
          const ended =
            projection.view.session.status === "ended"
              ? current
              : await applyTransition(
                  current,
                  unchangedBy(
                    endSession(
                      projection,
                      reason !== undefined && reason.length > 0
                        ? { cause: { policy: reason }, outcome: "completed" }
                        : { control: controlDeliveryFor(view), outcome: "completed" },
                    ),
                    { batches: [], remembered: view.turn.remembered },
                  ),
                  publish,
                );
          slice = {
            outcome: { kind: "ended", output: undefined },
            session: saveSessionProjection(ended, ctx),
            stepsRun: 0,
          };
          return;
        }
        let current = input.control === "clear" ? await cancelContinuations(session) : session;
        if (!turnPosition(currentProjection(ctx)).sessionStarted) {
          current = await applyTransition(
            current,
            unchangedBy(
              admitDeliveries([], { start: {} }),
              sessionView(currentProjection(ctx), current.state).turn,
            ),
            publish,
          );
        }
        const controlled = await createKernel({
          ...kernelConfig,
          control:
            input.control === "clear"
              ? clearSession
              : async (runtime, store) => {
                  const compacted = await compactHistory(runtime, store);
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
          session: saveSessionProjection(controlled.session, ctx),
          stepsRun: 0,
        };
        return;
      }
      if (input.input?.deliveries !== undefined && input.input.deliveries.length > 0) {
        const projection = currentProjection(ctx);
        const fresh = input.input.deliveries.filter(
          (d) => projection.view.deliveries[d.deliveryId] === undefined,
        );
        if (fresh.length > 0) {
          session = await applyTransition(
            session,
            unchangedBy(
              admitDeliveries(
                fresh.map((d) => ({ deliveryId: d.deliveryId })),
                turnPosition(projection).sessionStarted ? {} : { start: {} },
              ),
              sessionView(projection, session.state).turn,
            ),
            publish,
          );
        }
      }
      const stopWith = async (stop: CoreStop, from: HarnessSession) => {
        const current = stop === "cancel" ? await cancelContinuations(from) : from;
        const view = sessionView(currentProjection(ctx), current.state);
        const stopped = await applyTransition(
          current,
          stop === "cancel" ? cancel(view) : fail(view, stop),
          publish,
        );
        const { outputSchema: _clearedSchema, ...settled } = saveSessionProjection(stopped, ctx);
        slice = {
          outcome: {
            kind: "settled",
            ...(stop !== "cancel" && { turn: { isError: true, output: stop.message } }),
          },
          session: settled,
          stepsRun: 0,
        };
      };
      if (input.stop === "cancel") cancelled = true;
      if (input.stop !== undefined) return await stopWith(input.stop, session);
      if (recovery.exhausted) return await stopWith(TURN_INTERRUPTED, session);
      recordAppliedSession(ctx, session);
      const sliceOf = () =>
        runSlice({
          initialInput: input.input,
          initialSession:
            input.input?.outputSchema !== undefined
              ? { ...session, outputSchema: input.input.outputSchema }
              : session,
          maxSteps: input.maxSteps ?? DEFAULT_MAX_CORE_STEPS,
          runStep: ({ session: current, stepInput }) => step(current, stepInput),
          steeringSignal: input.steeringSignal,
        });
      const { checkpoint } = input;
      try {
        slice = await (checkpoint === undefined
          ? sliceOf()
          : withToolStartCheckpoint(
              () => checkpoint(snapshot(appliedSession<HarnessSession>(ctx) ?? session)),
              sliceOf,
            ));
      } catch (error) {
        if (!isTurnCancellation(error) && input.abortSignal?.aborted !== true) throw error;
        cancelled = true;
        const applied = appliedSession<HarnessSession>(ctx) ?? session;
        const message = normalizeMessage(input.input?.message);
        await stopWith(
          "cancel",
          message === undefined || applied.history.length > session.history.length
            ? applied
            : changeHistory(applied, {
                append: [createUserMessage("user", userContentOf(message))],
              }),
        );
      }
    });

    return {
      ...snapshot(slice.session),
      ...(cancelled && { cancelled: true }),
      outcome: slice.outcome,
      stepsRun: slice.stepsRun,
    };
  };
  return runWithIsolatedAsyncContext(
    async () => {
      inExecute = true;
      try {
        return await withCoreHost(hostPorts, execute);
      } finally {
        inExecute = false;
      }
    },
    { priority: input.priority, signal: input.abortSignal },
  );
}

async function reactTo(
  ctx: ContextContainer,
  agent: SessionAgent,
  facts: readonly SessionEvent[],
  history: HarnessSession["history"],
  isolate: boolean,
  priority?: "foreground" | "background",
): Promise<void> {
  if (facts.length === 0) return;
  try {
    const layers = (await agent.harness()).layers.filter((layer) => layer.definition?.on);
    if (layers.length === 0) return;
    const run = () =>
      contextStorage.run(ctx, () =>
        runInReadOnlyState(async () => {
          const { harness: _harness, ...eventCtx } = harnessContext(ctx, {
            history,
            system: async () => [],
            tools: async () => EMPTY_TOOLS,
          });
          for (const layer of layers.toReversed()) {
            const handlers = layer.definition!.on as Readonly<
              Record<string, ((event: SessionEvent, ctx: unknown) => unknown) | undefined>
            >;
            for (const fact of facts) {
              try {
                await handlers[fact.type]?.(fact, eventCtx);
              } catch (error) {
                log.warn("a harness event handler failed", { error, event: fact.type });
              }
            }
          }
        }),
      );
    await (isolate ? runWithIsolatedAsyncContext(run, { priority }) : run());
  } catch (error) {
    log.warn("the harness event handlers could not run", { error });
  }
}

function serializeCoreContext(ctx: ContextContainer): Record<string, unknown> {
  const serialized = serializeContext(ctx);
  delete serialized[SESSION_AGENT_CONTEXT_KEY_NAME];
  delete serialized[BUNDLE_CONTEXT_KEY_NAME];
  return serialized;
}

async function hydrateCoreContext(
  serializedContext: Record<string, unknown> | undefined,
): Promise<ContextContainer> {
  if (serializedContext === undefined) return new ContextContainer();
  const rest = { ...serializedContext };
  delete rest[SESSION_AGENT_CONTEXT_KEY_NAME];
  delete rest[BUNDLE_CONTEXT_KEY_NAME];
  return await deserializeContext(rest);
}
