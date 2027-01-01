import type { ContextReader } from "#context/key.js";
import { traceStepIndex } from "#instrumentation/scope.js";
import { actionIdempotencyKey, attemptIdempotencyKey } from "#instrumentation/idempotency.js";
import { ROOT_CONTEXT, type Context, type SpanContext, trace } from "@opentelemetry/api";

import type {
  InstrumentationHandlerContext,
  InstrumentationScope,
  InstrumentationExecutionOperation,
  InstrumentationCallRequestedEvent,
  InstrumentationCallSettledEvent,
} from "#instrumentation/lifecycle.js";
import { isTurnCancellation } from "#harness/turn-cancellation.js";
import { normalizeChannelAudience } from "#shared/channel-audience.js";
import {
  bindTraceStateStore,
  type AgentActionTraceState,
  type AgentTraceStateStore,
} from "#instrumentation/tracing/eve/agent-trace-state.js";
import { withChannelAudience } from "#instrumentation/tracing/eve/channel-audience-context.js";
import { connectionAuthorizationAttributes } from "#instrumentation/tracing/eve/connection-authorization.js";
import {
  traceSessionIdOf,
  withOperationTraceContext,
} from "#instrumentation/tracing/eve/conversation-context.js";
import { eveTurnIdentity } from "#instrumentation/tracing/eve/operation-input.js";
import type {
  AgentRun,
  AttemptOperation,
  CaptureDecision,
  ToolInput,
  ToolOperation,
} from "@vercel/agent-runs";

export interface AgentToolContext {
  readonly context: Context;
  readonly spanContext: SpanContext;
}

type ToolExecution = Extract<InstrumentationExecutionOperation, { type: "tool.call" }>;

interface Execution {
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

function actionHostContext(state: AgentActionTraceState): Context {
  return withOperationTraceContext(withChannelAudience(ROOT_CONTEXT, state.channelAudience), state);
}

export async function resumeTool(
  tracing: AgentRun,
  state: AgentActionTraceState,
): Promise<ToolOperation | undefined> {
  const turn = await tracing.resume({
    identity: eveTurnIdentity(state),
    context: actionHostContext(state),
  });
  return turn?.findTool(state.callId);
}

export function createAgentToolInstrumentation(input: {
  readonly tracing: AgentRun;
  readonly attemptFor: (
    scope: InstrumentationScope,
    ctx?: ContextReader,
  ) => Promise<AttemptOperation | undefined>;
  readonly stepFor: (scope: InstrumentationScope) => AttemptOperation | undefined;
  readonly recordInputs: boolean;
  readonly recordOutputs: boolean;
  readonly stateStore: AgentTraceStateStore;
}) {
  const executions = new Map<string, Execution>();
  const storeFor = (ctx?: ContextReader) => bindTraceStateStore(input.stateStore, ctx);
  const callKey = (scope: { sessionId: string; turnId: string }, callId: string) =>
    actionIdempotencyKey(scope.sessionId, scope.turnId, callId);

  async function stateFor(sessionId: string, turnId: string, callId: string, ctx?: ContextReader) {
    const store = storeFor(ctx);
    const direct = await store.get("action", actionIdempotencyKey(sessionId, turnId, callId));
    if (direct !== undefined) return direct;
    return (await store.entries("action")).find(
      ([, state]) => state.sessionId === sessionId && state.callId === callId,
    )?.[1];
  }

  async function ownerTool(sessionId: string, turnId: string, callId: string, ctx?: ContextReader) {
    const state = await stateFor(sessionId, turnId, callId, ctx);
    return state === undefined ? undefined : await resumeTool(input.tracing, state);
  }

  async function reenter(state: AgentActionTraceState, report: ToolInput) {
    const turn = await input.tracing.resume({
      identity: eveTurnIdentity(state),
      context: actionHostContext(state),
    });
    if (turn?.findTool(state.callId) === undefined) return undefined;
    if (state.ownerCallId !== undefined) return turn.findTool(state.callId);
    const parent = turn.findAttempt({ stepIndex: state.stepIndex, attempt: state.attemptIndex });
    return parent === undefined ? turn.findTool(state.callId) : parent.tool(report);
  }

  async function settleExecution(
    execution: Execution,
    dispatched: AgentActionTraceState,
    ctx?: ContextReader,
  ) {
    const terminal = execution.terminal;
    if (terminal === undefined) return;
    executions.delete(execution.idempotencyKey);
    if (terminal.failed) execution.tool.recordError(terminal.error);
    else if (terminal.durationMs !== undefined)
      execution.tool.attributes({ "gen_ai.execute_tool.duration": terminal.durationMs / 1000 });
    await storeFor(ctx).set("action", execution.idempotencyKey, {
      ...dispatched,
      toolEndTimeMs: terminal.completedAtMs,
    });
  }

  async function onDispatchStarted(
    event: InstrumentationCallRequestedEvent,
    handlerCtx?: InstrumentationHandlerContext,
  ): Promise<void> {
    const stepIndex = traceStepIndex(event.scope);
    if (event.scope.turnId === undefined || stepIndex === undefined) return;
    const ctx = handlerCtx?.ctx;
    const store = storeFor(ctx);
    let state = await store.get("action", event.idempotencyKey);
    if (state === undefined) {
      const parent =
        event.ownerCallId === undefined
          ? await input.attemptFor(event.scope, ctx)
          : await ownerTool(event.scope.sessionId, event.scope.turnId, event.ownerCallId, ctx);
      if (parent === undefined || parent.finished) return;
      const tool = await parent.tool({
        callId: event.callId,
        name: event.toolName,
        kind:
          event.capability.kind === "agent"
            ? event.capability.remote
              ? "remote-agent-call"
              : "subagent-call"
            : event.capability.kind === "skill"
              ? "load-skill"
              : "tool-call",
        arguments: input.recordInputs ? event.input : undefined,
        startTimeMs: event.startedAtMs,
      });
      tool.attributes({ "agent.tool.is_framework": event.frameworkTool === true });
      const traceSessionId =
        event.scope.traceSessionId ??
        (await store.get("turn", JSON.stringify([event.scope.sessionId, event.scope.turnId])))
          ?.traceSessionId ??
        (await store.get("session", event.scope.sessionId))?.traceSessionId ??
        traceSessionIdOf(event.scope);
      state = {
        attemptId: attemptIdempotencyKey(event.scope),
        attemptIndex: event.scope.attempt,
        callId: event.callId,
        channelAudience: normalizeChannelAudience(event.scope.channelAudience),
        context: { ...tool.reference, isRemote: false },
        ...(event.ownerCallId !== undefined && { ownerCallId: event.ownerCallId }),
        rootSessionId: event.scope.rootSessionId,
        sessionId: event.scope.sessionId,
        stepIndex,
        traceSessionId,
        turnId: event.scope.turnId,
      };
      await store.set("action", event.idempotencyKey, state);
      const execution = executions.get(event.idempotencyKey);
      if (execution !== undefined) await settleExecution(execution, state, ctx);
    }
    if (event.capability.kind === "agent") {
      await store.set("anchor", event.idempotencyKey, state);
    }
  }

  async function onDispatchTerminal(
    event: InstrumentationCallSettledEvent,
    handlerCtx?: InstrumentationHandlerContext,
  ): Promise<void> {
    const ctx = handlerCtx?.ctx;
    const store = storeFor(ctx);
    const state = await store.get("action", event.idempotencyKey);
    if (state === undefined) return;
    try {
      const tool = await resumeTool(input.tracing, state);
      const failed = event.outcome !== "completed";
      if (event.taskId !== undefined) tool?.attributes({ "agent.task.id": event.taskId });
      await tool?.complete({
        outcome: event.outcome === "interrupted" ? "cancelled" : event.outcome,
        failed,
        errorType: failed ? event.errorCode : undefined,
        error: failed ? event.error : undefined,
        output: input.recordOutputs && !failed ? event.output : undefined,
        usage: event.usage,
        endTimeMs: event.acceptedAtMs ?? state.toolEndTimeMs,
      });
    } finally {
      await store.delete("action", event.idempotencyKey);
    }
  }

  async function executionFor(
    operation: ToolExecution & { callId: string; toolName: string },
    ceiling: CaptureDecision,
    ctx?: ContextReader,
  ) {
    if (operation.scope.turnId === undefined) return undefined;
    const key = callKey(
      { sessionId: operation.scope.sessionId, turnId: operation.scope.turnId },
      operation.callId,
    );
    const known = executions.get(key);
    if (known !== undefined) return known;
    const state = await stateFor(
      operation.scope.sessionId,
      operation.scope.turnId,
      operation.callId,
      ctx,
    );
    const report: ToolInput = {
      callId: operation.callId,
      name: operation.toolName,
      arguments: input.recordInputs && ceiling.recordInputs ? operation.input : undefined,
      startTimeMs: operation.startedAtMs,
    };
    const tool =
      state === undefined
        ? await input.stepFor(operation.scope)?.tool(report)
        : await reenter(state, report);
    if (tool === undefined || executions.size >= OPEN_EXECUTIONS) return undefined;
    const execution: Execution = {
      attemptId: attemptIdempotencyKey(operation.scope),
      idempotencyKey: key,
      tool,
    };
    executions.set(key, execution);
    return execution;
  }

  async function finishExecution(
    execution: Execution,
    terminal: Execution["terminal"],
    ctx?: ContextReader,
  ) {
    execution.terminal = terminal;
    const key = execution.idempotencyKey;
    const dispatched = await storeFor(ctx).get("action", key);
    if (dispatched !== undefined) await settleExecution(execution, dispatched, ctx);
  }

  return {
    stateFor,
    async contextFor(sessionId: string, turnId: string, callId: string, ctx?: ContextReader) {
      const state = await stateFor(sessionId, turnId, callId, ctx);
      return state === undefined ? undefined : toolContext(state);
    },
    async deleteForSession(sessionId: string, ctx?: ContextReader) {
      const store = storeFor(ctx);
      for (const kind of ["action", "anchor"] as const)
        for (const [key, state] of await store.entries(kind))
          if (state.sessionId === sessionId) await store.delete(kind, key);
    },
    async forgetAttempt(scope: InstrumentationScope, ctx?: ContextReader) {
      const store = storeFor(ctx);
      for (const [key, state] of await store.entries("action"))
        if (state.attemptId === attemptIdempotencyKey(scope)) await store.delete("action", key);
    },
    async drain(
      attemptId: string,
      failure?: {
        readonly outcome: "failed";
        readonly error: unknown;
        readonly errorType?: string;
      },
      ctx?: ContextReader,
    ) {
      const store = storeFor(ctx);
      for (const [key, execution] of executions) {
        if (execution.attemptId !== attemptId) continue;
        executions.delete(key);
        if ((await store.get("action", key)) !== undefined) continue;
        const terminal = execution.terminal;
        if (failure !== undefined) {
          await execution.tool.complete(failure);
          continue;
        }
        if (terminal?.durationMs !== undefined && !terminal.failed)
          execution.tool.attributes({ "gen_ai.execute_tool.duration": terminal.durationMs / 1000 });
        await execution.tool.complete({
          failed: terminal?.failed,
          error: terminal?.error,
          output: terminal?.output,
          endTimeMs: terminal?.completedAtMs,
        });
      }
    },
    async runInContext<T>(
      operation: ToolExecution,
      execute: () => PromiseLike<T>,
      ceiling: CaptureDecision,
      fallback: () => Promise<T>,
      ctx?: ContextReader,
    ): Promise<T> {
      if (operation.callId === undefined || operation.toolName === undefined) return fallback();
      const execution = await executionFor(
        { ...operation, callId: operation.callId, toolName: operation.toolName },
        ceiling,
        ctx,
      );
      if (execution === undefined || execution.tool.finished) return fallback();
      execution.tool.attributes({ "agent.tool.is_framework": operation.frameworkTool === true });
      const startedAtMs = operation.startedAtMs ?? Date.now();
      try {
        const result = await execution.tool.run(execute, ceiling);
        const completedAtMs = operation.completedAtMs ?? Date.now();
        await finishExecution(
          execution,
          {
            completedAtMs,
            durationMs: completedAtMs - startedAtMs,
            failed: operation.failed === true,
            output: input.recordOutputs && ceiling.recordOutputs ? result : undefined,
          },
          ctx,
        );
        return result;
      } catch (error) {
        const authorization = connectionAuthorizationAttributes(error);
        if (authorization !== undefined) execution.tool.attributes(authorization);
        const failed = !isTurnCancellation(error);
        await finishExecution(
          execution,
          {
            completedAtMs: Date.now(),
            failed,
            error: failed && ceiling.recordOutputs ? error : undefined,
          },
          ctx,
        );
        throw error;
      }
    },
    events: {
      "call.requested": onDispatchStarted,
      "call.settled": onDispatchTerminal,
    },
  };
}

function toolContext(state: AgentActionTraceState): AgentToolContext {
  return {
    context: withOperationTraceContext(
      withChannelAudience(
        trace.setSpan(ROOT_CONTEXT, trace.wrapSpanContext(state.context)),
        state.channelAudience,
      ),
      state,
    ),
    spanContext: state.context,
  };
}
