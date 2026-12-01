import { ROOT_CONTEXT, context, trace } from "#compiled/@opentelemetry/api/index.js";
import type {
  AgentRun,
  AgentSpanIdGenerator,
  AgentTelemetry,
  AttemptOperation,
  CaptureDecision,
  ModelOperation,
  ToolInput,
  ToolOperation,
} from "#compiled/@vercel/agent-runs/index.js";
import { contentAttribute } from "#compiled/@vercel/agent-runs/otel.js";
import { contextStorage } from "#context/container.js";
import { isUserMessageKind } from "#harness/messages.js";
import { enteredView } from "#harness/session-machine/current.js";
import { isTurnCancellation } from "#harness/turn-cancellation.js";
import {
  actionIdempotencyKey,
  attemptIdempotencyKey,
  type InstrumentationCallRequestedEvent,
  type InstrumentationCallSettledEvent,
  type InstrumentationContextRunner,
  type InstrumentationExecutionOperation,
  type InstrumentationHandlerContext,
  type InstrumentationInteractionKind,
  type InstrumentationInteractionOpenedEvent,
  type InstrumentationInteractionSettledEvent,
  type InstrumentationModelCallStartedEvent,
  type InstrumentationModelCallTerminalEvent,
  type InstrumentationModelStartedEvent,
  type InstrumentationModelTerminalEvent,
  type InstrumentationProviderDefinition,
  type InstrumentationScope,
  type InstrumentationSessionEndedEvent,
  type InstrumentationSessionStartedEvent,
  type InstrumentationTraceContext,
  type InstrumentationTraceSeed,
  type InstrumentationTurnStartedEvent,
} from "#instrumentation/lifecycle.js";
import { traceStepIndex } from "#instrumentation/scope.js";
import { resolveInstrumentationEnvironment } from "#internal/application/dev-environment.js";
import { normalizeChannelAudience } from "#shared/channel-audience.js";
import type { ConversationEnvironment } from "#shared/conversation-context.js";
import { isObject } from "#shared/guards.js";
import { isSampledTrace } from "#shared/trace-policy.js";
import { createAgentMemoryInstrumentation } from "#tracing/eve/agent-memory-instrumentation.js";
import type {
  AgentActionTraceState,
  AgentTraceStateStore,
} from "#tracing/eve/agent-trace-state.js";
import { withChannelAudience } from "#tracing/eve/channel-audience-context.js";
import { connectionAuthorizationAttributes } from "#tracing/eve/connection-authorization.js";
import {
  gatewayCostAttributes,
  gatewayRoutingAttributes,
  readGatewayCostData,
} from "#tracing/eve/gateway.js";
import type { TraceCapturePolicy } from "#tracing/eve/otel-declaration.js";
import { createEveCapturePolicy } from "#tracing/eve/policy.js";
import {
  createEveSessionTracing,
  createEveTracing,
  eveActivationMetadata,
  eveTurnIdentity,
} from "#tracing/eve/session.js";

export interface AgentOtelInstrumentationInput {
  readonly telemetry: AgentTelemetry;
  readonly idGenerator: AgentSpanIdGenerator;
  readonly environment?: ConversationEnvironment;
  readonly recordInputs?: boolean;
  readonly recordOutputs?: boolean;
  readonly frameworkVersion: string;
  readonly stateStore: AgentTraceStateStore;
  readonly tracePolicy?: TraceCapturePolicy;
}

interface AgentOtelInstrumentation {
  readonly hook: InstrumentationProviderDefinition;
  readonly prepareSessionTrace: (
    e: InstrumentationSessionStartedEvent,
  ) => Promise<InstrumentationTraceSeed>;
  readonly prepareTurnTrace: (
    e: InstrumentationTurnStartedEvent,
  ) => Promise<InstrumentationTraceSeed>;
  readonly readTurnTraceContext: (
    sessionId: string,
    turnId: string,
  ) => Promise<InstrumentationTraceContext | undefined>;
  readonly decision: AgentRun["decision"];
  readonly runInContext: InstrumentationContextRunner;
}

interface ToolExecutionRecord {
  readonly attemptId: string;
  readonly idempotencyKey: string;
  readonly tool: ToolOperation;
  terminal?: {
    readonly completedAtMs: number;
    readonly durationMs?: number;
    readonly failed: boolean;
    readonly error?: unknown;
    readonly output?: unknown;
  };
}

const OPEN_EXECUTIONS = 10000;
const APPROVAL_KINDS: Partial<Record<InstrumentationInteractionKind, string>> = {
  approval: "tool-approval",
};
const APPROVAL_OUTCOMES: Partial<
  Record<
    InstrumentationInteractionSettledEvent["outcome"],
    "approved" | "denied" | "cancelled" | "ignored" | "invalid"
  >
> = {
  abandoned: "cancelled",
  accepted: "approved",
  declined: "denied",
  expired: "cancelled",
  interrupted: "cancelled",
  withdrawn: "ignored",
};

const attemptFailed = (e: InstrumentationModelTerminalEvent): boolean =>
  e.type === "model.retried" || (e.outcome !== "completed" && e.outcome !== "cancelled");

export function createAgentOtelInstrumentation(
  input: AgentOtelInstrumentationInput,
): AgentOtelInstrumentation {
  const environment = input.environment ?? resolveInstrumentationEnvironment();
  const recordInputs = input.recordInputs ?? false;
  const recordOutputs = input.recordOutputs ?? false;
  const tracing = createEveTracing(input);
  const capturePolicy = createEveCapturePolicy({
    stateStore: input.stateStore,
    environment,
    recordInputs,
    recordOutputs,
  });
  const steps = new Map<string, AttemptOperation>();
  const modelSpans = new Map<string, Map<string, ModelOperation>>();
  const executions = new Map<string, ToolExecutionRecord>();
  const sessionTracing = createEveSessionTracing({ ...input, environment, tracing, capturePolicy });
  const memory = createAgentMemoryInstrumentation({ ...input, environment, tracing });

  const turnState = (sessionId: string, turnId: string) =>
    input.stateStore.get("turn", JSON.stringify([sessionId, turnId]));

  async function resumeTool(state: AgentActionTraceState): Promise<ToolOperation | undefined> {
    const turn = await tracing.resume({
      identity: eveTurnIdentity(state),
      context: withChannelAudience(ROOT_CONTEXT, state.channelAudience),
    });
    return turn?.findTool(state.callId);
  }

  async function actionStateFor(sessionId: string, turnId: string, callId: string) {
    return (
      (await input.stateStore.get("action", actionIdempotencyKey(sessionId, turnId, callId))) ??
      (await input.stateStore.entries("action")).find(
        ([, s]) => s.sessionId === sessionId && s.callId === callId,
      )?.[1]
    );
  }

  async function toolFor(sessionId: string, turnId: string, callId: string) {
    const state = await actionStateFor(sessionId, turnId, callId);
    return state === undefined ? undefined : resumeTool(state);
  }

  async function attemptFor(scope: InstrumentationScope) {
    const known = steps.get(attemptIdempotencyKey(scope));
    if (known !== undefined) return known;
    const stepIndex = traceStepIndex(scope);
    if (scope.turnId === undefined || stepIndex === undefined) return undefined;
    const turn = await sessionTracing.turnFor(
      scope.sessionId,
      scope.turnId,
      withChannelAudience(ROOT_CONTEXT, scope.channelAudience),
    );
    const idx = { stepIndex, attempt: scope.attempt };
    return turn?.findAttempt(idx) ?? (turn?.finished === false ? turn.attempt(idx) : undefined);
  }

  async function settleExecution(exec: ToolExecutionRecord, dispatched: AgentActionTraceState) {
    const { terminal } = exec;
    if (terminal === undefined) return;
    executions.delete(exec.idempotencyKey);
    if (terminal.failed) exec.tool.recordError(terminal.error);
    else if (terminal.durationMs !== undefined)
      exec.tool.attributes({ "gen_ai.execute_tool.duration": terminal.durationMs / 1000 });
    await input.stateStore.set("action", exec.idempotencyKey, {
      ...dispatched,
      toolEndTimeMs: terminal.completedAtMs,
    });
  }

  async function openTurnOf(scope: InstrumentationScope) {
    if (scope.turnId === undefined || traceStepIndex(scope) !== undefined) return undefined;
    const turn = await turnState(scope.sessionId, scope.turnId);
    if (turn === undefined || !isSampledTrace(turn.context)) return undefined;
    const op = await sessionTracing.turnFor(
      scope.sessionId,
      scope.turnId,
      withChannelAudience(ROOT_CONTEXT, scope.channelAudience),
    );
    return op?.finished === false ? op : undefined;
  }

  async function runToolInContext<T>(
    operation: Extract<InstrumentationExecutionOperation, { type: "tool.call" }>,
    execute: () => PromiseLike<T>,
    ceiling: CaptureDecision,
    fallback: () => Promise<T>,
  ): Promise<T> {
    if (
      operation.callId === undefined ||
      operation.toolName === undefined ||
      operation.scope.turnId === undefined
    )
      return fallback();
    const key = actionIdempotencyKey(
      operation.scope.sessionId,
      operation.scope.turnId,
      operation.callId,
    );
    let exec = executions.get(key);
    if (exec === undefined) {
      const state = await actionStateFor(
        operation.scope.sessionId,
        operation.scope.turnId,
        operation.callId,
      );
      const report: ToolInput = {
        callId: operation.callId,
        name: operation.toolName,
        arguments: recordInputs && ceiling.recordInputs ? operation.input : undefined,
        startTimeMs: operation.startedAtMs,
      };
      let tool: ToolOperation | undefined;
      if (state === undefined) {
        tool = await steps.get(attemptIdempotencyKey(operation.scope))?.tool(report);
      } else {
        const turn = await tracing.resume({
          identity: eveTurnIdentity(state),
          context: withChannelAudience(ROOT_CONTEXT, state.channelAudience),
        });
        const existing = turn?.findTool(state.callId);
        if (existing !== undefined) {
          const parent =
            state.ownerCallId === undefined
              ? turn?.findAttempt({ stepIndex: state.stepIndex, attempt: state.attemptIndex })
              : undefined;
          tool = parent === undefined ? existing : await parent.tool(report);
        }
      }
      if (tool === undefined || executions.size >= OPEN_EXECUTIONS) return fallback();
      exec = { attemptId: attemptIdempotencyKey(operation.scope), idempotencyKey: key, tool };
      executions.set(key, exec);
    }
    if (exec.tool.finished) return fallback();
    exec.tool.attributes({ "agent.tool.is_framework": operation.frameworkTool === true });
    const startedAtMs = operation.startedAtMs ?? Date.now();
    const finishExec = async (terminal: ToolExecutionRecord["terminal"]) => {
      exec!.terminal = terminal;
      const dispatched = await input.stateStore.get("action", exec!.idempotencyKey);
      if (dispatched !== undefined) await settleExecution(exec!, dispatched);
    };
    try {
      const result = await exec.tool.run(execute, ceiling);
      const completedAtMs = operation.completedAtMs ?? Date.now();
      await finishExec({
        completedAtMs,
        durationMs: completedAtMs - startedAtMs,
        failed: operation.failed === true,
        output: recordOutputs && ceiling.recordOutputs ? result : undefined,
      });
      return result;
    } catch (error) {
      const auth = connectionAuthorizationAttributes(error);
      if (auth !== undefined) exec.tool.attributes(auth);
      const failed = !isTurnCancellation(error);
      await finishExec({
        completedAtMs: Date.now(),
        failed,
        error: failed && ceiling.recordOutputs ? error : undefined,
      });
      throw error;
    }
  }

  const onStepTerminal = async (event: InstrumentationModelTerminalEvent): Promise<void> => {
    const attemptKey = attemptIdempotencyKey(event.scope);
    const failed = attemptFailed(event);
    for (const op of modelSpans.get(attemptKey)?.values() ?? []) {
      if (failed) await op.fail(event.error);
      else
        await op.complete({ outcome: "completed", result: { finishReason: "unknown", usage: {} } });
    }
    modelSpans.delete(attemptKey);
    for (const [key, exec] of executions) {
      if (exec.attemptId !== attemptKey) continue;
      executions.delete(key);
      if ((await input.stateStore.get("action", key)) !== undefined) continue;
      if (failed) {
        await exec.tool.fail(event.error);
        continue;
      }
      if (exec.terminal?.durationMs !== undefined && !exec.terminal.failed)
        exec.tool.attributes({ "gen_ai.execute_tool.duration": exec.terminal.durationMs / 1000 });
      await exec.tool.complete({
        failed: exec.terminal?.failed,
        error: exec.terminal?.error,
        output: exec.terminal?.output,
        endTimeMs: exec.terminal?.completedAtMs,
      });
    }
    const attempt = steps.get(attemptKey) ?? (await attemptFor(event.scope));
    steps.delete(attemptKey);
    if (failed) {
      await attempt?.fail(event.error);
      for (const [k, s] of await input.stateStore.entries("action"))
        if (s.attemptId === attemptKey) await input.stateStore.delete("action", k);
    } else await attempt?.complete();
  };

  return {
    prepareSessionTrace: sessionTracing.prepareSessionTrace,
    prepareTurnTrace: sessionTracing.prepareTurnTrace,
    readTurnTraceContext: sessionTracing.readTurnTraceContext,
    decision: tracing.decision,
    hook: {
      name: "eve.otel",
      projectEvent: capturePolicy.projectEvent,
      receivesTurnScopes: true,
      tracePolicy: () => ({ emit: true, recordInputs, recordOutputs }),
      events: {
        "session.started": async (e) => {
          await sessionTracing.prepareSessionTrace(e);
        },
        "turn.started": async (e) => {
          await sessionTracing.prepareTurnTrace(e);
        },
        "turn.settled": sessionTracing.turnSettled,
        "session.ended": async (e: InstrumentationSessionEndedEvent) => {
          await sessionTracing.sessionEnded(e);
          for (const kind of ["action", "anchor"] as const)
            for (const [k, s] of await input.stateStore.entries(kind))
              if (s.sessionId === e.sessionId) await input.stateStore.delete(kind, k);
          await input.stateStore.delete("session", e.sessionId);
        },
        "delivery.consumed": async (e) => {
          if (e.turnId === undefined) return;
          const ctx = contextStorage.getStore();
          if (ctx !== undefined && enteredView(ctx)?.deliveries[e.deliveryId]?.parts?.length === 0)
            return;
          await input.stateStore.update("turn", JSON.stringify([e.sessionId, e.turnId]), (turn) => {
            if (!isSampledTrace(turn.context) || turn.consumedDeliveryId === null) return turn;
            if (turn.consumedDeliveryId !== undefined && turn.consumedDeliveryId !== e.deliveryId)
              return { ...turn, channelDelivery: undefined, consumedDeliveryId: null };
            return {
              ...turn,
              consumedDeliveryId: e.deliveryId,
              channelDelivery: e.delivery && {
                ...e.delivery,
                inputAttribute: recordInputs ? contentAttribute(e.input) : undefined,
              },
            };
          });
        },
        "model.started": async (e: InstrumentationModelStartedEvent) => {
          const stepIndex = traceStepIndex(e.scope);
          if (e.scope.turnId === undefined || stepIndex === undefined) return;
          const turn = await turnState(e.scope.sessionId, e.scope.turnId);
          if (turn === undefined || !isSampledTrace(turn.context)) return;
          const session = await input.stateStore.get("session", e.scope.sessionId);
          const op = await sessionTracing.turnFor(
            e.scope.sessionId,
            e.scope.turnId,
            withChannelAudience(ROOT_CONTEXT, e.scope.channelAudience),
          );
          if (op === undefined || op.finished) return;
          const activeSc = trace.getSpan(context.active())?.spanContext();
          steps.set(
            attemptIdempotencyKey(e.scope),
            await op.attempt({
              stepIndex,
              attempt: e.scope.attempt,
              runtimeContext: e.runtimeContext,
              channel: eveActivationMetadata({ session, turn, sessionId: e.scope.sessionId })
                .channel,
              links:
                activeSc === undefined || activeSc.traceId === turn.context.traceId
                  ? undefined
                  : [{ relationship: "execution.delivery", context: activeSc }],
            }),
          );
        },
        "model.settled": onStepTerminal,
        "model.retried": onStepTerminal,
        "model.call.started": async (e: InstrumentationModelCallStartedEvent) => {
          const parent = steps.get(attemptIdempotencyKey(e.scope)) ?? (await openTurnOf(e.scope));
          if (parent === undefined) return;
          const op = await parent.modelCall(
            {
              provider: e.model.provider,
              modelId: e.model.modelId,
              messages: recordInputs
                ? e.input?.messages.map((m) =>
                    isObject(m) && m.role === "user"
                      ? { ...m, kind: isUserMessageKind(m.kind) ? m.kind : undefined }
                      : m,
                  )
                : undefined,
              instructions: recordInputs ? e.input?.instructions : undefined,
              tools: recordInputs ? e.input?.tools : undefined,
              runtimeContext: e.runtimeContext,
            },
            e.idempotencyKey,
          );
          const attemptKey = attemptIdempotencyKey(e.scope);
          let models = modelSpans.get(attemptKey);
          if (models === undefined) modelSpans.set(attemptKey, (models = new Map()));
          models.set(e.idempotencyKey, op);
        },
        "model.call.settled": async (e: InstrumentationModelCallTerminalEvent) => {
          const attemptKey = attemptIdempotencyKey(e.scope);
          const models = modelSpans.get(attemptKey);
          const op = models?.get(e.idempotencyKey);
          models?.delete(e.idempotencyKey);
          const target = steps.get(attemptKey) ?? op;
          if (e.outcome === "completed" && target !== undefined) {
            const cost = readGatewayCostData(e.providerMetadata);
            if (cost !== undefined) target.attributes(gatewayCostAttributes(cost));
            if (cost?.generationId !== undefined && op !== undefined && op !== target)
              op.attributes({ "gen_ai.generation.id": cost.generationId });
            const routing = gatewayRoutingAttributes(e.providerMetadata);
            if (routing !== undefined) target.attributes(routing);
          }
          if (op === undefined) return;
          if (e.outcome === "completed")
            await op.complete({
              outcome: "completed",
              result: { ...e, content: recordOutputs ? e.content : undefined },
            });
          else if (isTurnCancellation(e.error)) await op.complete({ outcome: "cancelled" });
          else await op.fail(e.error);
        },
        "call.requested": async (e: InstrumentationCallRequestedEvent) => {
          const stepIndex = traceStepIndex(e.scope);
          if (e.scope.turnId === undefined || stepIndex === undefined) return;
          let state = await input.stateStore.get("action", e.idempotencyKey);
          if (state === undefined) {
            const parent =
              e.ownerCallId === undefined
                ? await attemptFor(e.scope)
                : await toolFor(e.scope.sessionId, e.scope.turnId, e.ownerCallId);
            if (parent === undefined || parent.finished) return;
            const tool = await parent.tool({
              callId: e.callId,
              name: e.toolName,
              kind:
                e.capability.kind === "agent"
                  ? e.capability.remote
                    ? "remote-agent-call"
                    : "subagent-call"
                  : e.capability.kind === "skill"
                    ? "load-skill"
                    : "tool-call",
              arguments: recordInputs ? e.input : undefined,
              startTimeMs: e.startedAtMs,
            });
            tool.attributes({ "agent.tool.is_framework": e.frameworkTool === true });
            state = {
              attemptId: attemptIdempotencyKey(e.scope),
              attemptIndex: e.scope.attempt,
              callId: e.callId,
              channelAudience: normalizeChannelAudience(e.scope.channelAudience),
              context: { ...tool.reference, isRemote: false },
              ...(e.ownerCallId !== undefined && { ownerCallId: e.ownerCallId }),
              rootSessionId: e.scope.rootSessionId,
              sessionId: e.scope.sessionId,
              stepIndex,
              turnId: e.scope.turnId,
            };
            await input.stateStore.set("action", e.idempotencyKey, state);
            const exec = executions.get(e.idempotencyKey);
            if (exec !== undefined) await settleExecution(exec, state);
          }
          if (e.capability.kind === "agent")
            await input.stateStore.set("anchor", e.idempotencyKey, state);
        },
        "call.settled": async (e: InstrumentationCallSettledEvent) => {
          const state = await input.stateStore.get("action", e.idempotencyKey);
          if (state === undefined) return;
          try {
            const tool = await resumeTool(state);
            const failed = e.outcome !== "completed";
            if (e.taskId !== undefined) tool?.attributes({ "agent.task.id": e.taskId });
            await tool?.complete({
              outcome: e.outcome === "interrupted" ? "cancelled" : e.outcome,
              failed,
              errorType: failed ? e.errorCode : undefined,
              error: failed ? e.error : undefined,
              output: recordOutputs && !failed ? e.output : undefined,
              usage: e.usage,
              endTimeMs: e.acceptedAtMs ?? state.toolEndTimeMs,
            });
          } finally {
            await input.stateStore.delete("action", e.idempotencyKey);
          }
        },
        "interaction.opened": async (
          e: InstrumentationInteractionOpenedEvent,
          ctx: InstrumentationHandlerContext,
        ) => {
          const { call, scope } = e;
          if (scope.turnId === undefined || ctx.state.get() !== undefined) return;
          const tool = call && (await toolFor(scope.sessionId, scope.turnId, call.callId));
          const parent = tool ?? (await sessionTracing.turnFor(scope.sessionId, scope.turnId));
          const approval = await parent?.approval({
            connectionName: e.signIn?.name,
            kind: APPROVAL_KINDS[e.kind] ?? e.kind,
            request: e.request,
            requestId: e.interactionId,
          });
          if (approval === undefined) return;
          const locator = { sessionId: scope.sessionId, turnId: scope.turnId };
          ctx.state.set(tool && call ? { ...locator, callId: call.callId } : locator);
        },
        "interaction.settled": async (
          e: InstrumentationInteractionSettledEvent,
          ctx: InstrumentationHandlerContext,
        ) => {
          const stored = ctx.state.get();
          if (stored === null || typeof stored !== "object" || Array.isArray(stored)) return;
          const { callId, sessionId, turnId } = stored as Record<string, unknown>;
          if (typeof sessionId !== "string" || typeof turnId !== "string") return;
          const tool =
            typeof callId === "string" ? await toolFor(sessionId, turnId, callId) : undefined;
          const approval =
            typeof callId === "string"
              ? tool?.findApproval(e.interactionId)
              : (await sessionTracing.turnFor(sessionId, turnId))?.findApproval(e.interactionId);
          if (approval === undefined) return;
          if (e.responder !== undefined) {
            approval.attributes({
              "agent.approval.responder.type": e.responder.type,
              "agent.approval.responder.id": e.responder.id,
            });
            if (e.kind === "approval" && e.outcome === "accepted")
              tool?.attributes({
                "agent.tool.approver.type": e.responder.type,
                "agent.tool.approver.id": e.responder.id,
              });
          }
          if (e.kind === "sign-in" && e.outcome === "failed" && e.reason !== undefined)
            approval.attributes({ "agent.connection.authorization.reason": e.reason });
          if (e.outcome === "failed") await approval.fail(e.error);
          else
            await approval.complete({
              outcome: APPROVAL_OUTCOMES[e.outcome] ?? "invalid",
              response: e.answer,
            });
        },
      },
    },
    async runInContext(operation, execute) {
      if (operation.type === "memory.operation") return memory.runInContext(operation, execute);
      const ceiling = { emit: true, ...(await capturePolicy.forOperation(operation.scope)) };
      const inTurn = async () => {
        if (operation.scope.turnId === undefined) return execute();
        const turn = await sessionTracing.turnFor(
          operation.scope.sessionId,
          operation.scope.turnId,
          withChannelAudience(ROOT_CONTEXT, operation.scope.channelAudience),
        );
        if (turn !== undefined && !turn.finished) return turn.run(execute, ceiling);
        return input.telemetry.suppressed !== undefined &&
          (await sessionTracing.dropped(operation.scope.sessionId, operation.scope.turnId))
          ? input.telemetry.suppressed(execute)
          : execute();
      };
      if (operation.type === "tool.call")
        return runToolInContext(operation, execute, ceiling, inTurn);
      const model = modelSpans
        .get(attemptIdempotencyKey(operation.scope))
        ?.get(operation.idempotencyKey);
      return model !== undefined && !model.finished ? model.run(execute, ceiling) : inTurn();
    },
  };
}
