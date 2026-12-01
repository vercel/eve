import {
  localTraceOperations,
  traceModelName,
  traceSessionId,
  traceStringAttribute,
  traceToolName,
  uniqueLocalTraceSpans,
  type LocalTraceOperation,
} from "#tracing/local/trace-operations.js";
import type { LocalTraceSpan } from "#tracing/local/trace-reader.js";
import { summarizeLocalTrace, type LocalTraceSummary } from "#tracing/local/trace-summary.js";

interface TraceAnalysisSelector {
  readonly excludeSessionId?: string;
  readonly fromMs?: number;
  readonly sessionId?: string;
  readonly toMs?: number;
  readonly turnId?: string;
}

export interface TraceTokenUsage {
  readonly inputTokens?: number;
  readonly outputTokens?: number;
  readonly cacheReadTokens?: number;
  readonly cacheWriteTokens?: number;
}

interface TraceTimelineRecord {
  readonly actionDurationMs?: number;
  readonly actionName?: string;
  readonly callId?: string;
  readonly category: "model" | "other" | "tool";
  readonly durationMs: number;
  readonly endOffsetMs: number;
  readonly error?: string;
  readonly model?: string;
  readonly outcome: "completed" | "failed";
  readonly parentSpanId?: string;
  readonly sessionId?: string;
  readonly spanId: string;
  readonly startOffsetMs: number;
  readonly toolName?: string;
  readonly turnId?: string;
  readonly usage?: TraceTokenUsage;
}

export interface TraceAnalysisGroup {
  readonly modelWorkMs: number;
  readonly modelCalls: number;
  readonly sessionId?: string;
  readonly toolWorkMs: number;
  readonly toolCalls: number;
  readonly turnId?: string;
}

type Mutable<T> = { -readonly [K in keyof T]: T[K] };

const TOKEN_FIELDS = [
  ["inputTokens", "gen_ai.usage.input_tokens"],
  ["outputTokens", "gen_ai.usage.output_tokens"],
  ["cacheReadTokens", "gen_ai.usage.cache_read.input_tokens"],
  ["cacheWriteTokens", "gen_ai.usage.cache_write.input_tokens"],
] as const;

export function analyzeLocalTrace(
  traceId: string,
  spans: readonly LocalTraceSpan[],
  selector: TraceAnalysisSelector = {},
) {
  const unique = uniqueLocalTraceSpans(spans);
  const inherited = new Map(localTraceOperations(unique).map(({ span }) => [span.spanId, span]));
  const selected = unique.filter((s) => {
    const span = inherited.get(s.spanId) ?? s;
    const sessionId = traceSessionId(span);
    const turnId = traceStringAttribute(span, "agent.turn.id");
    const startMs = Number(span.startTimeNs / 1_000_000n);
    return (
      (selector.excludeSessionId === undefined || sessionId !== selector.excludeSessionId) &&
      (selector.sessionId === undefined || sessionId === selector.sessionId) &&
      (selector.turnId === undefined || turnId === selector.turnId) &&
      (selector.fromMs === undefined || startMs >= selector.fromMs) &&
      (selector.toMs === undefined || startMs <= selector.toMs)
    );
  });
  const startTimeNs = selected.reduce(
    (min, s) => (s.startTimeNs < min ? s.startTimeNs : min),
    selected[0]?.startTimeNs ?? 0n,
  );
  const records = localTraceOperations(selected)
    .map((op) => recordFor(op, startTimeNs))
    .sort(
      (a, b) =>
        a.startOffsetMs - b.startOffsetMs ||
        a.endOffsetMs - b.endOffsetMs ||
        a.spanId.localeCompare(b.spanId),
    );
  const byGroup = new Map<string, Mutable<TraceAnalysisGroup>>();
  let modelWorkMs = 0;
  let toolWorkMs = 0;
  for (const r of records) {
    const key = JSON.stringify([r.sessionId, r.turnId]);
    let g = byGroup.get(key);
    if (g === undefined) {
      g = { modelCalls: 0, modelWorkMs: 0, toolCalls: 0, toolWorkMs: 0 };
      if (r.sessionId !== undefined) g.sessionId = r.sessionId;
      if (r.turnId !== undefined) g.turnId = r.turnId;
      byGroup.set(key, g);
    }
    if (r.category === "model") {
      g.modelCalls += 1;
      g.modelWorkMs += r.durationMs;
      modelWorkMs += r.durationMs;
    } else if (r.category === "tool") {
      g.toolCalls += 1;
      g.toolWorkMs += r.durationMs;
      toolWorkMs += r.durationMs;
    }
  }
  return {
    summary: summarizeLocalTrace(traceId, selected) as LocalTraceSummary,
    groups: [...byGroup.values()] as readonly TraceAnalysisGroup[],
    modelWorkMs,
    toolWorkMs,
    records,
  };
}

function recordFor(op: LocalTraceOperation, startTimeNs: bigint): TraceTimelineRecord {
  const { span, category } = op;
  const record: Mutable<TraceTimelineRecord> = {
    category,
    durationMs: Number(span.endTimeNs - span.startTimeNs) / 1_000_000,
    endOffsetMs: Number(span.endTimeNs - startTimeNs) / 1_000_000,
    outcome: span.statusCode === 2 ? "failed" : "completed",
    spanId: span.spanId,
    startOffsetMs: Number(span.startTimeNs - startTimeNs) / 1_000_000,
  };
  const callId = traceStringAttribute(span, "gen_ai.tool.call.id");
  const model = traceModelName(span);
  const sessionId = traceSessionId(span);
  const name = traceToolName(span);
  const turnId = traceStringAttribute(span, "agent.turn.id");
  if (callId !== undefined) record.callId = callId;
  if (span.statusMessage !== undefined) record.error = span.statusMessage;
  if (model !== undefined) record.model = model;
  if (span.parentSpanId !== undefined) record.parentSpanId = span.parentSpanId;
  if (sessionId !== undefined) record.sessionId = sessionId;
  if (name !== undefined && category === "tool") record.toolName = name;
  if (name !== undefined && category === "other") record.actionName = name;
  if (turnId !== undefined) record.turnId = turnId;
  if (op.actionDurationMs !== undefined) record.actionDurationMs = op.actionDurationMs;
  if (category === "model") {
    const usage: Mutable<TraceTokenUsage> = {};
    for (const [field, attr] of TOKEN_FIELDS) {
      const v = span.attributes[attr];
      if (typeof v === "number" && Number.isFinite(v) && v >= 0) usage[field] = v;
    }
    if (Object.keys(usage).length > 0) record.usage = usage;
  }
  return record;
}
