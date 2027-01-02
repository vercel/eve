import { ROOT_CONTEXT, context, trace } from "@opentelemetry/api";
import type {
  InstrumentationMemoryExecutionOperation,
  MemoryInstrumentationResult,
} from "#instrumentation/memory.js";
import type { ConversationEnvironment } from "#context/conversation-context.js";
import type { ContextReader } from "#context/key.js";
import {
  bindTraceStateStore,
  type AgentTraceStateStore,
} from "#instrumentation/tracing/eve/agent-trace-state.js";
import { withChannelAudience } from "#instrumentation/tracing/eve/channel-audience-context.js";
import { withOperationTraceContext } from "#instrumentation/tracing/eve/conversation-context.js";
import { eveTurnIdentity } from "#instrumentation/tracing/eve/operation-input.js";
import { createEveCapturePolicy } from "#instrumentation/tracing/eve/policy.js";
import { type AgentRun } from "@vercel/agent-runs";
import { activeTraceOperation } from "@vercel/agent-runs/otel";

export function recordMemoryToolStore(storeId: string, slot: string): void {
  activeTraceOperation()?.memory?.store({ storeId, slot });
}

export function createAgentMemoryInstrumentation(input: {
  tracing: AgentRun;
  environment: ConversationEnvironment;
  recordInputs?: boolean;
  recordOutputs?: boolean;
  stateStore: AgentTraceStateStore;
}) {
  const capturePolicy = createEveCapturePolicy({
    stateStore: input.stateStore,
    environment: input.environment,
    recordInputs: input.recordInputs === true,
    recordOutputs: input.recordOutputs === true,
  });
  return {
    async runInContext<T>(
      operation: InstrumentationMemoryExecutionOperation,
      execute: () => PromiseLike<T>,
      ctx?: ContextReader,
    ): Promise<T> {
      const store = bindTraceStateStore(input.stateStore, ctx);
      const session = await store.get("session", operation.sessionId);
      const turn =
        operation.turnId === undefined
          ? undefined
          : await store.get("turn", JSON.stringify([operation.sessionId, operation.turnId]));
      const active = activeTraceOperation();
      const reference = active?.reference ?? turn?.context ?? session?.context;
      if (reference === undefined) return await execute();
      const host =
        active === undefined
          ? withOperationTraceContext(
              withChannelAudience(
                trace.setSpan(ROOT_CONTEXT, trace.wrapSpanContext(reference)),
                session?.channelAudience,
              ),
              {
                rootSessionId:
                  turn?.rootSessionId ?? session?.rootSessionId ?? operation.rootSessionId,
                sessionId: operation.sessionId,
                traceSessionId:
                  turn?.traceSessionId ?? session?.traceSessionId ?? operation.traceSessionId,
              },
            )
          : context.active();
      const capture = {
        emit: (reference.traceFlags & 1) !== 0,
        ...(await capturePolicy.forOperation({ sessionId: operation.sessionId }, ctx)),
      };
      const data = {
        identity: eveTurnIdentity({ ...operation, turnId: operation.turnId ?? "" }),
        parent: reference,
        context: host,
        capture,
        phase: operation.phase,
        slot: operation.slot,
        storeId: operation.storeId,
        describe(value: T) {
          const result = value as MemoryInstrumentationResult<unknown>;
          return { recordCount: result.recordCount, records: result.outputRecords };
        },
      };
      const memory = input.tracing.memory;
      return operation.operationName === "search_memory"
        ? await memory.search(data, execute)
        : await memory.write(data, execute);
    },
  };
}
