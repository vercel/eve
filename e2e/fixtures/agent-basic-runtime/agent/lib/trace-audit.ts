import type { SpanProcessor } from "eve/instrumentation/otel";

interface AuditSpan {
  name: string;
  traceId: string;
  spanId: string;
  parentSpanId?: string;
  attributes: Readonly<Record<string, unknown>>;
  ended: boolean;
}

// Instrumentation and tools load in separate bundles, so they share the buffer
// globally. Spans are kept per run so concurrent evals cannot evict each other's.
const runs = ((globalThis as Record<symbol, unknown>)[
  Symbol.for("agent-basic-runtime.trace-audit")
] ??= new Map()) as Map<string, AuditSpan[]>;

export const traceAuditProcessor: SpanProcessor = {
  onStart(value) {
    const span = value as {
      name?: string;
      attributes?: Readonly<Record<string, unknown>>;
      spanContext?: () => { traceId: string; spanId: string };
      parentSpanContext?: { spanId: string };
    };
    const runId = span.attributes?.["agent.run.id"];
    if (span.spanContext === undefined || span.name === undefined || typeof runId !== "string")
      return;
    const reference = span.spanContext();
    let spans = runs.get(runId);
    if (spans === undefined) {
      spans = [];
      runs.set(runId, spans);
      if (runs.size > 64) runs.delete(runs.keys().next().value!);
    }
    spans.push({
      name: span.name,
      ...reference,
      parentSpanId: span.parentSpanContext?.spanId,
      attributes: { ...span.attributes },
      ended: false,
    });
    while (spans.length > 128) spans.shift();
  },
  onEnd(value) {
    const span = value as {
      attributes: Readonly<Record<string, unknown>>;
      spanContext: () => { spanId: string };
    };
    const runId = span.attributes["agent.run.id"];
    if (typeof runId !== "string") return;
    const recorded = runs.get(runId)?.find((entry) => entry.spanId === span.spanContext().spanId);
    if (recorded !== undefined) {
      recorded.attributes = { ...span.attributes };
      recorded.ended = true;
    }
  },
  async forceFlush() {},
  async shutdown() {},
};

export function inspectTrace(runId: string) {
  const owned = runs.get(runId) ?? [];
  // PrivateSpanFilteringProcessor buffers a step's child chat span until its
  // parent agent.step ends, so inspect the most recently completed step pair.
  const modelOf = (step: AuditSpan) =>
    owned.find(
      (span) =>
        span.ended &&
        span.name.startsWith("chat ") &&
        span.parentSpanId === step.spanId &&
        span.traceId === step.traceId,
    );
  const step = [...owned]
    .reverse()
    .find((span) => span.ended && span.name === "agent.step" && modelOf(span) !== undefined);
  const model = step === undefined ? undefined : modelOf(step);
  return {
    modelStep: step !== undefined && model !== undefined,
    content:
      typeof model?.attributes["gen_ai.input.messages"] === "string" &&
      typeof model?.attributes["gen_ai.output.messages"] === "string",
    identity:
      step !== undefined &&
      model !== undefined &&
      [step, model].every(
        (span) =>
          span.attributes["agent.trace.schema.version"] === 4 &&
          typeof span.attributes["gen_ai.conversation.id"] === "string",
      ),
  };
}
