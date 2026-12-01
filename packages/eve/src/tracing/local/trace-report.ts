import { USAGE_FIELDS as AGENT_USAGE_ATTRIBUTES } from "#compiled/@vercel/agent-runs/otel.js";

import {
  definedValues,
  traceModelName,
  traceNumberAttribute,
  traceSessionId,
  traceStringAttribute,
  traceToolName,
  type LocalTraceSpan,
} from "#tracing/local/trace-reader.js";

export interface LocalTraceOperation {
  readonly span: LocalTraceSpan;
  readonly category: "model" | "other" | "tool";
  readonly actionDurationMs?: number;
}

export interface TraceTokenUsage {
  readonly inputTokens?: number;
  readonly outputTokens?: number;
  readonly cacheReadTokens?: number;
  readonly cacheWriteTokens?: number;
}

export interface TraceAnalysisGroup {
  readonly modelWorkMs: number;
  readonly modelCalls: number;
  readonly sessionId?: string;
  readonly toolWorkMs: number;
  readonly toolCalls: number;
  readonly turnId?: string;
}

export type LocalTraceSummary = ReturnType<typeof summarizeLocalTrace>;

export type LocalTraceSortBy = "duration" | "failures" | "inputTokens" | "latest";

interface TraceAnalysisSelector {
  readonly excludeSessionId?: string;
  readonly fromMs?: number;
  readonly sessionId?: string;
  readonly toMs?: number;
  readonly turnId?: string;
}

interface TraceQueryFilter {
  readonly agentName?: string;
  readonly failedOnly?: boolean;
  readonly sessionId?: string;
  readonly toolName?: string;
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

type Mutable<T> = { -readonly [K in keyof T]: T[K] };

const TOKEN_FIELDS = [
  ["inputTokens", "gen_ai.usage.input_tokens"],
  ["outputTokens", "gen_ai.usage.output_tokens"],
  ["cacheReadTokens", "gen_ai.usage.cache_read.input_tokens"],
  ["cacheWriteTokens", "gen_ai.usage.cache_write.input_tokens"],
] as const;

const RANKINGS: Record<LocalTraceSortBy, (summary: LocalTraceSummary) => number> = {
  duration: (summary) => summary.durationMs,
  failures: (summary) => summary.errorSpanCount,
  inputTokens: (summary) => summary.inputTokens,
  latest: (summary) => Date.parse(summary.startedAt),
};

const milliseconds = (span: Pick<LocalTraceSpan, "startTimeNs" | "endTimeNs">): number =>
  Number(span.endTimeNs - span.startTimeNs) / 1_000_000;
const startTimeMs = (span: LocalTraceSpan): number => Number(span.startTimeNs / 1_000_000n);
const startOffset = (span: LocalTraceSpan, startTimeNs: bigint): number =>
  Number(span.startTimeNs - startTimeNs) / 1_000_000;
const endOffset = (span: LocalTraceSpan, startTimeNs: bigint): number =>
  Number(span.endTimeNs - startTimeNs) / 1_000_000;

export function uniqueLocalTraceSpans(spans: readonly LocalTraceSpan[]): LocalTraceSpan[] {
  const byId = new Map<string, LocalTraceSpan>();
  for (const span of spans) if (!byId.has(span.spanId)) byId.set(span.spanId, span);
  return [...byId.values()];
}

export function localTraceOperations(spans: readonly LocalTraceSpan[]): LocalTraceOperation[] {
  const byId = new Map(spans.map((span) => [span.spanId, span]));
  const paired = new Set<string>();
  const operations = spans.flatMap((span): LocalTraceOperation[] => {
    const category = operationCategory(span);
    if (category === undefined) return [];
    const action = span.parentSpanId === undefined ? undefined : byId.get(span.parentSpanId);
    if (!isToolExecutionOf(span, action)) return [{ category, span }];
    paired.add(action.spanId);
    return [mergeToolExecution(category, span, action)];
  });
  return operations.filter(({ span }) => !paired.has(span.spanId));
}

function operationCategory(span: LocalTraceSpan): LocalTraceOperation["category"] | undefined {
  const operation = span.attributes["gen_ai.operation.name"];
  if (operation === "chat") return "model";
  if (operation === "execute_tool") return "tool";
  if (span.name !== "agent.action") return undefined;
  return span.attributes["agent.action.kind"] === "tool-call" ? "tool" : "other";
}

function isToolExecutionOf(
  span: LocalTraceSpan,
  action: LocalTraceSpan | undefined,
): action is LocalTraceSpan {
  return (
    span.attributes["gen_ai.operation.name"] === "execute_tool" &&
    action?.name === "agent.action" &&
    traceToolName(action) === traceToolName(span)
  );
}

function mergeToolExecution(
  category: LocalTraceOperation["category"],
  span: LocalTraceSpan,
  action: LocalTraceSpan,
): LocalTraceOperation {
  const failed = action.statusCode === 2;
  return {
    category,
    span: {
      ...span,
      attributes: { ...action.attributes, ...span.attributes },
      parentSpanId: action.parentSpanId,
      statusCode: failed ? action.statusCode : span.statusCode,
      statusMessage: failed ? action.statusMessage : span.statusMessage,
    },
    actionDurationMs:
      action.attributes["agent.action.kind"] === "subagent-call" ? milliseconds(action) : undefined,
  };
}

export const localTraceSpanCostUsd = (span: LocalTraceSpan): number | undefined =>
  traceNumberAttribute(span, "gen_ai.usage.gateway_cost") ??
  traceNumberAttribute(span, "gen_ai.usage.cost");

export function summarizeLocalTrace(traceId: string, spans: readonly LocalTraceSpan[]) {
  const unique = uniqueLocalTraceSpans(spans);
  const steps = unique.filter((span) => span.name === "agent.step");
  const total = (pick: (span: LocalTraceSpan) => number | undefined): number =>
    steps.reduce((sum, span) => sum + (pick(span) ?? 0), 0);
  const costs = steps
    .map(localTraceSpanCostUsd)
    .filter((cost): cost is number => cost !== undefined);
  const operations = localTraceOperations(unique);
  const tools = operations.filter((operation) => operation.category === "tool");
  const start = unique.reduce(
    (min, span) => (span.startTimeNs < min ? span.startTimeNs : min),
    unique[0]?.startTimeNs ?? 0n,
  );
  const end = unique.reduce((max, span) => (span.endTimeNs > max ? span.endTimeNs : max), start);
  return {
    traceId,
    startedAt: new Date(Number(start / 1_000_000n)).toISOString(),
    durationMs: Number(end - start) / 1_000_000,
    spanCount: unique.length,
    agentNames: definedValues(
      unique.map((span) => traceStringAttribute(span, "agent.name")),
    ).sort(),
    conversationIds: definedValues(
      unique.map((span) => traceStringAttribute(span, "gen_ai.conversation.id")),
    ).sort(),
    sessionIds: definedValues(unique.map(traceSessionId)).sort(),
    models: definedValues(unique.map(traceModelName)).sort(),
    toolNames: definedValues(tools.map(({ span }) => traceToolName(span))).sort(),
    modelCalls: operations.filter((operation) => operation.category === "model").length,
    toolCalls: tools.length,
    errorSpanCount: unique.filter((span) => span.statusCode === 2).length,
    cacheReadTokens: total(
      (span) =>
        traceNumberAttribute(span, AGENT_USAGE_ATTRIBUTES.cacheReadTokens) ??
        traceNumberAttribute(span, "gen_ai.usage.cache_read.input_tokens"),
    ),
    cacheWriteTokens: total(
      (span) =>
        traceNumberAttribute(span, AGENT_USAGE_ATTRIBUTES.cacheWriteTokens) ??
        traceNumberAttribute(span, "gen_ai.usage.cache_creation.input_tokens"),
    ),
    costUsd: costs.length === 0 ? undefined : costs.reduce((sum, cost) => sum + cost, 0),
    inputTokens: total((span) => traceNumberAttribute(span, "agent.usage.input_tokens")),
    outputTokens: total((span) => traceNumberAttribute(span, "agent.usage.output_tokens")),
  };
}

export function analyzeLocalTrace(
  traceId: string,
  spans: readonly LocalTraceSpan[],
  selector: TraceAnalysisSelector = {},
) {
  const unique = uniqueLocalTraceSpans(spans);
  const inherited = new Map(localTraceOperations(unique).map(({ span }) => [span.spanId, span]));
  const selected = unique.filter((span) =>
    matchesSelector(inherited.get(span.spanId) ?? span, selector),
  );
  const startTimeNs = selected.reduce(
    (min, span) => (span.startTimeNs < min ? span.startTimeNs : min),
    selected[0]?.startTimeNs ?? 0n,
  );
  const records = localTraceOperations(selected)
    .map((operation) => recordFor(operation, startTimeNs))
    .sort(
      (left, right) =>
        left.startOffsetMs - right.startOffsetMs ||
        left.endOffsetMs - right.endOffsetMs ||
        left.spanId.localeCompare(right.spanId),
    );
  return {
    summary: summarizeLocalTrace(traceId, selected),
    groups: groupRecords(records),
    modelWorkMs: workMs(records, "model"),
    toolWorkMs: workMs(records, "tool"),
    records,
  };
}

function matchesSelector(span: LocalTraceSpan, selector: TraceAnalysisSelector): boolean {
  const sessionId = traceSessionId(span);
  const startMs = startTimeMs(span);
  return (
    (selector.excludeSessionId === undefined || sessionId !== selector.excludeSessionId) &&
    (selector.sessionId === undefined || sessionId === selector.sessionId) &&
    (selector.turnId === undefined ||
      traceStringAttribute(span, "agent.turn.id") === selector.turnId) &&
    (selector.fromMs === undefined || startMs >= selector.fromMs) &&
    (selector.toMs === undefined || startMs <= selector.toMs)
  );
}

function workMs(records: readonly TraceTimelineRecord[], category: "model" | "tool"): number {
  return records
    .filter((record) => record.category === category)
    .reduce((sum, record) => sum + record.durationMs, 0);
}

function groupRecords(records: readonly TraceTimelineRecord[]): readonly TraceAnalysisGroup[] {
  const groups = new Map<string, Mutable<TraceAnalysisGroup>>();
  for (const record of records) {
    const key = JSON.stringify([record.sessionId, record.turnId]);
    const group = groups.get(key) ?? {
      modelCalls: 0,
      modelWorkMs: 0,
      sessionId: record.sessionId,
      toolCalls: 0,
      toolWorkMs: 0,
      turnId: record.turnId,
    };
    groups.set(key, group);
    if (record.category === "model") {
      group.modelCalls += 1;
      group.modelWorkMs += record.durationMs;
    } else if (record.category === "tool") {
      group.toolCalls += 1;
      group.toolWorkMs += record.durationMs;
    }
  }
  return [...groups.values()];
}

function recordFor(operation: LocalTraceOperation, startTimeNs: bigint): TraceTimelineRecord {
  const { span, category, actionDurationMs } = operation;
  const name = traceToolName(span);
  return {
    category,
    durationMs: milliseconds(span),
    endOffsetMs: endOffset(span, startTimeNs),
    outcome: span.statusCode === 2 ? "failed" : "completed",
    spanId: span.spanId,
    startOffsetMs: startOffset(span, startTimeNs),
    actionDurationMs,
    actionName: category === "other" ? name : undefined,
    callId: traceStringAttribute(span, "gen_ai.tool.call.id"),
    error: span.statusMessage,
    model: traceModelName(span),
    parentSpanId: span.parentSpanId,
    sessionId: traceSessionId(span),
    toolName: category === "tool" ? name : undefined,
    turnId: traceStringAttribute(span, "agent.turn.id"),
    usage: category === "model" ? tokenUsage(span) : undefined,
  };
}

function tokenUsage(span: LocalTraceSpan): TraceTokenUsage | undefined {
  const usage: Mutable<TraceTokenUsage> = {};
  for (const [field, attribute] of TOKEN_FIELDS) {
    const value = span.attributes[attribute];
    if (typeof value === "number" && Number.isFinite(value) && value >= 0) usage[field] = value;
  }
  return Object.keys(usage).length === 0 ? undefined : usage;
}

export function queryLocalTraceSummaries(
  summaries: readonly LocalTraceSummary[],
  options: TraceQueryFilter & { readonly limit: number; readonly sortBy: LocalTraceSortBy },
): { readonly matches: readonly LocalTraceSummary[]; readonly truncated: boolean } {
  const matches = summaries
    .filter((summary) => matchesQueryFilter(summary, options))
    .sort(
      (left, right) =>
        RANKINGS[options.sortBy](right) - RANKINGS[options.sortBy](left) ||
        left.traceId.localeCompare(right.traceId),
    );
  return { matches: matches.slice(0, options.limit), truncated: matches.length > options.limit };
}

function matchesQueryFilter(summary: LocalTraceSummary, filter: TraceQueryFilter): boolean {
  return (
    (filter.agentName === undefined || summary.agentNames.includes(filter.agentName)) &&
    (filter.sessionId === undefined || summary.sessionIds.includes(filter.sessionId)) &&
    (filter.toolName === undefined || summary.toolNames.includes(filter.toolName)) &&
    (filter.failedOnly !== true || summary.errorSpanCount > 0)
  );
}
