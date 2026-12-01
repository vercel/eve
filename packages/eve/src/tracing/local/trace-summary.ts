import { USAGE_FIELDS as AGENT_USAGE_ATTRIBUTES } from "#compiled/@vercel/agent-runs/otel.js";
import {
  localTraceOperations,
  traceModelName,
  traceSessionId,
  traceStringAttribute,
  traceToolName,
  uniqueLocalTraceSpans,
} from "#tracing/local/trace-operations.js";
import type { LocalTraceSpan } from "#tracing/local/trace-reader.js";

export interface LocalTraceSummary {
  readonly traceId: string;
  readonly startedAt: string;
  readonly durationMs: number;
  readonly spanCount: number;
  readonly agentNames: readonly string[];
  readonly conversationIds: readonly string[];
  readonly sessionIds: readonly string[];
  readonly models: readonly string[];
  readonly toolNames: readonly string[];
  readonly modelCalls: number;
  readonly toolCalls: number;
  readonly errorSpanCount: number;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cacheReadTokens: number;
  readonly cacheWriteTokens: number;
  readonly costUsd?: number;
}

const numAttr = (span: LocalTraceSpan, key: string): number | undefined => {
  const v = span.attributes[key];
  const n = typeof v === "number" ? v : typeof v === "string" && v.trim() !== "" ? Number(v) : NaN;
  return Number.isFinite(n) && n >= 0 ? n : undefined;
};

export const localTraceSpanCostUsd = (span: LocalTraceSpan): number | undefined =>
  numAttr(span, "gen_ai.usage.gateway_cost") ?? numAttr(span, "gen_ai.usage.cost");

export function summarizeLocalTrace(
  traceId: string,
  spans: readonly LocalTraceSpan[],
): LocalTraceSummary {
  const unique = uniqueLocalTraceSpans(spans);
  const models = new Set<string>();
  const agentNames = new Set<string>();
  const conversationIds = new Set<string>();
  const sessionIds = new Set<string>();
  const toolNames = new Set<string>();
  let start = unique[0]?.startTimeNs ?? 0n;
  let end = start;
  let cacheReadTokens = 0;
  let cacheWriteTokens = 0;
  let costUsd: number | undefined;
  let errorSpanCount = 0;
  let inputTokens = 0;
  let outputTokens = 0;

  for (const s of unique) {
    if (s.startTimeNs < start) start = s.startTimeNs;
    if (s.endTimeNs > end) end = s.endTimeNs;
    const m = traceModelName(s);
    if (m) models.add(m);
    const a = traceStringAttribute(s, "agent.name");
    if (a) agentNames.add(a);
    const c = traceStringAttribute(s, "gen_ai.conversation.id");
    if (c) conversationIds.add(c);
    const sid = traceSessionId(s);
    if (sid) sessionIds.add(sid);
    if (s.statusCode === 2) errorSpanCount += 1;
    if (s.name !== "agent.step") continue;
    inputTokens += numAttr(s, "agent.usage.input_tokens") ?? 0;
    outputTokens += numAttr(s, "agent.usage.output_tokens") ?? 0;
    cacheReadTokens +=
      numAttr(s, AGENT_USAGE_ATTRIBUTES.cacheReadTokens) ??
      numAttr(s, "gen_ai.usage.cache_read.input_tokens") ??
      0;
    cacheWriteTokens +=
      numAttr(s, AGENT_USAGE_ATTRIBUTES.cacheWriteTokens) ??
      numAttr(s, "gen_ai.usage.cache_creation.input_tokens") ??
      0;
    const cost = localTraceSpanCostUsd(s);
    if (cost !== undefined) costUsd = (costUsd ?? 0) + cost;
  }

  let modelCalls = 0;
  let toolCalls = 0;
  for (const op of localTraceOperations(unique)) {
    if (op.category === "model") modelCalls += 1;
    else if (op.category === "tool") {
      toolCalls += 1;
      const t = traceToolName(op.span);
      if (t) toolNames.add(t);
    }
  }

  return {
    traceId,
    startedAt: new Date(Number(start / 1_000_000n)).toISOString(),
    durationMs: Number(end - start) / 1_000_000,
    spanCount: unique.length,
    agentNames: [...agentNames].sort(),
    conversationIds: [...conversationIds].sort(),
    sessionIds: [...sessionIds].sort(),
    models: [...models].sort(),
    toolNames: [...toolNames].sort(),
    modelCalls,
    toolCalls,
    errorSpanCount,
    cacheReadTokens,
    cacheWriteTokens,
    costUsd,
    inputTokens,
    outputTokens,
  };
}
