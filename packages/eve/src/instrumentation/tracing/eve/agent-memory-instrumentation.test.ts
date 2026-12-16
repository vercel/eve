import { context as apiContext } from "@opentelemetry/api";
import { AsyncLocalStorageContextManager } from "@opentelemetry/context-async-hooks";
import {
  BasicTracerProvider,
  InMemorySpanExporter,
  SimpleSpanProcessor,
} from "@opentelemetry/sdk-trace-base";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  createAgentRun,
  otelTelemetry,
  type AgentRun,
} from "#compiled/@vercel/agent-runs/index.js";
import {
  createAgentMemoryInstrumentation,
  recordMemoryToolStore,
} from "#instrumentation/tracing/eve/agent-memory-instrumentation.js";
import type {
  AgentSessionTraceState,
  AgentTraceStateStore,
  AgentTraceValues,
} from "#instrumentation/tracing/eve/agent-trace-state.js";

const identity = { conversationId: "alice-conversation", runId: "alice-run", turnId: "turn_0" };
const capture = { emit: true, recordInputs: false, recordOutputs: false };

function storeWith(session: Partial<AgentSessionTraceState>): AgentTraceStateStore {
  const entries = new Map<string, unknown>([
    [
      "session:session-1",
      {
        context: { spanId: "b".repeat(16), traceFlags: 1, traceId: "a".repeat(32) },
        rootSessionId: "session-1",
        traceSessionId: "session-1",
        ...session,
      },
    ],
  ]);
  return {
    delete: (kind, key) => void entries.delete(`${kind}:${key}`),
    entries: () => [],
    get: <K extends keyof AgentTraceValues>(kind: K, key: string) =>
      entries.get(`${kind}:${key}`) as AgentTraceValues[K] | undefined,
    set: (kind, key, value) => void entries.set(`${kind}:${key}`, value),
    update: () => {},
  };
}

let exporter: InMemorySpanExporter;
let manager: AsyncLocalStorageContextManager;
let tracing: AgentRun;

beforeEach(() => {
  exporter = new InMemorySpanExporter();
  const provider = new BasicTracerProvider({
    spanProcessors: [new SimpleSpanProcessor(exporter)],
  });
  manager = new AsyncLocalStorageContextManager().enable();
  apiContext.setGlobalContextManager(manager);
  tracing = createAgentRun({ telemetry: otelTelemetry({ provider }) });
});

afterEach(async () => {
  apiContext.disable();
  manager.disable();
  await tracing.shutdown();
});

describe("recordMemoryToolStore", () => {
  it("names the memory store on the tool span the call runs in, without content capture", async () => {
    const turn = await tracing.turn({ agentName: "support", identity, sequence: 0, capture });
    const attempt = await turn.attempt({ stepIndex: 0, attempt: 0 });
    const tool = await attempt.tool({ callId: "call-1", name: "profile__save" });

    await tool.run(async () => recordMemoryToolStore("memscope1_alice", "profile"));
    await tool.complete();
    await attempt.complete();
    await turn.complete();

    const span = exporter.getFinishedSpans().find((next) => next.name.includes("profile__save"));
    expect(span?.attributes).toMatchObject({
      "agent.memory.slot": "profile",
      "gen_ai.memory.store.id": "memscope1_alice",
    });
  });

  it("does nothing outside a traced tool call", () => {
    expect(() => recordMemoryToolStore("memscope1_alice", "profile")).not.toThrow();
    expect(exporter.getFinishedSpans()).toEqual([]);
  });
});

describe("createAgentMemoryInstrumentation", () => {
  const operation = {
    idempotencyKey: "mem-op-1",
    operationName: "search_memory" as const,
    phase: "recall",
    rootSessionId: "session-1",
    sessionId: "session-1",
    slot: "profile",
    storeId: "memscope1_alice",
    traceSessionId: "session-1",
    turnId: "turn_0",
    type: "memory.operation" as const,
  };

  const memoryResult = {
    value: "ok",
    recordCount: 1,
    outputRecords: [{ id: "rec-1", content: "alice prefers concise answers" }],
  };

  it("suppresses memory input records when recordInputs is false even if the trace decision allows recording", async () => {
    const memory = createAgentMemoryInstrumentation({
      environment: "production",
      recordInputs: false,
      recordOutputs: true,
      stateStore: storeWith({
        channelAudience: "public",
        decision: { action: "record", recordInputs: true, recordOutputs: true },
      }),
      tracing,
    });

    await memory.runInContext(operation, async () => memoryResult);

    const span = exporter.getFinishedSpans().find((next) => next.name.includes("search_memory"));
    expect(span?.attributes).toMatchObject({
      "agent.memory.phase": "recall",
      "agent.memory.slot": "profile",
      "gen_ai.memory.record.count": 1,
      "gen_ai.memory.store.id": "memscope1_alice",
    });
    expect(span?.attributes["gen_ai.memory.records"]).toBeUndefined();
  });

  it("records memory input records when recordInputs is true and the trace decision allows recording", async () => {
    const memory = createAgentMemoryInstrumentation({
      environment: "production",
      recordInputs: true,
      recordOutputs: false,
      stateStore: storeWith({
        channelAudience: "public",
        decision: { action: "record", recordInputs: true, recordOutputs: true },
      }),
      tracing,
    });

    await memory.runInContext(operation, async () => memoryResult);

    const span = exporter.getFinishedSpans().find((next) => next.name.includes("search_memory"));
    expect(span?.attributes).toMatchObject({
      "agent.memory.phase": "recall",
      "agent.memory.slot": "profile",
      "gen_ai.memory.record.count": 1,
      "gen_ai.memory.store.id": "memscope1_alice",
    });
    expect(JSON.parse(String(span?.attributes["gen_ai.memory.records"]))).toEqual(
      memoryResult.outputRecords,
    );
  });
});
