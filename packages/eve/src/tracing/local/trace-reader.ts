import type { Dirent } from "node:fs";
import { readdir, readFile, stat } from "node:fs/promises";
import { join } from "node:path";

import {
  resolveLocalTraceSchemaDirectory,
  resolveLocalTraceSegmentsDirectory,
} from "#tracing/local/trace-span-processor.js";

const TRACE_ID_PATTERN = /^[0-9a-f]{32}$/u;
const SPAN_ID_PATTERN = /^[0-9a-f]{16}$/u;
const SPAN_FILE_PATTERN = /^[0-9a-f]{16}\.otlp\.json$/u;
const MAX_SEGMENT_BYTES = 8 * 1024 * 1024;
const MAX_UINT64 = 18_446_744_073_709_551_615n;

export const DIRECT_TOOL_CALL_ATTRIBUTE = "eve.tool.invocation";
export const DIRECT_TOOL_CALL_VALUE = "direct";

interface SpanRecord {
  readonly attributes: Readonly<Record<string, unknown>>;
  readonly name: string;
}

export interface LocalTraceSpanEvent {
  readonly attributes: Readonly<Record<string, unknown>>;
  readonly name: string;
  readonly timeNs: bigint;
}

export interface LocalTraceSpan {
  readonly attributes: Readonly<Record<string, unknown>>;
  readonly endTimeNs: bigint;
  readonly events: readonly LocalTraceSpanEvent[];
  readonly kind?: number;
  readonly name: string;
  readonly parentSpanId?: string;
  readonly scope?: string;
  readonly spanId: string;
  readonly startTimeNs: bigint;
  readonly statusCode: number;
  readonly statusMessage?: string;
  readonly traceId: string;
}

export interface LocalTrace {
  readonly agentName?: string;
  readonly endTimeNs: bigint;
  readonly conversationId?: string;
  readonly conversationIds: readonly string[];
  readonly spans: readonly LocalTraceSpan[];
  readonly startTimeNs: bigint;
  readonly traceId: string;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const isMissing = (error: unknown): boolean => (error as NodeJS.ErrnoException).code === "ENOENT";
const compareTimes = (left: bigint, right: bigint): number =>
  left < right ? -1 : left > right ? 1 : 0;

export function isDirectToolCallSpan(span: Pick<SpanRecord, "attributes">): boolean {
  return span.attributes[DIRECT_TOOL_CALL_ATTRIBUTE] === DIRECT_TOOL_CALL_VALUE;
}

export function isAgentActivationSpan(span: SpanRecord): boolean {
  return (
    span.name === "agent.turn" ||
    (span.attributes["gen_ai.operation.name"] === "invoke_agent" &&
      span.attributes["agent.invocation.role"] !== "caller" &&
      typeof span.attributes["agent.turn.id"] === "string")
  );
}

export const isAgentTurnSpan = (span: LocalTraceSpan): boolean => isAgentActivationSpan(span);

export function agentTurnIdentity(span: SpanRecord): string | undefined {
  const turnId = span.attributes["agent.turn.id"];
  if (typeof turnId !== "string") return undefined;
  const sessionId = span.attributes["agent.run.id"];
  return `${typeof sessionId === "string" ? sessionId : ""}\0${turnId}`;
}

export function traceStringAttribute(
  span: Pick<SpanRecord, "attributes">,
  key: string,
): string | undefined {
  const value = span.attributes[key];
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

export function traceNumberAttribute(
  span: Pick<SpanRecord, "attributes">,
  key: string,
): number | undefined {
  const value = span.attributes[key];
  const parsed =
    typeof value === "number"
      ? value
      : typeof value === "string" && value.trim() !== ""
        ? Number(value)
        : Number.NaN;
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : undefined;
}

export const traceModelName = (span: LocalTraceSpan): string | undefined =>
  traceStringAttribute(span, "agent.model.id") ??
  traceStringAttribute(span, "gen_ai.request.model");

export const traceToolName = (span: LocalTraceSpan): string | undefined =>
  traceStringAttribute(span, "gen_ai.tool.name") ?? traceStringAttribute(span, "agent.action.name");

export const traceSessionId = (span: LocalTraceSpan): string | undefined =>
  traceStringAttribute(span, "agent.run.id") ?? traceStringAttribute(span, "agent.session.id");

export function definedValues<T>(values: readonly (T | undefined)[]): T[] {
  return [...new Set(values.filter((value): value is T => value !== undefined))];
}

async function listEntries(path: string): Promise<Dirent<string>[] | undefined> {
  try {
    return await readdir(path, { withFileTypes: true });
  } catch (error) {
    if (isMissing(error)) return undefined;
    throw error;
  }
}

export async function listLocalTraceIds(appRoot: string): Promise<string[]> {
  const entries = (await listEntries(resolveLocalTraceSchemaDirectory(appRoot))) ?? [];
  return entries
    .filter((entry) => entry.isDirectory() && TRACE_ID_PATTERN.test(entry.name))
    .map((entry) => entry.name);
}

export async function readLocalTraceActivityMs(
  appRoot: string,
  traceId: string,
): Promise<number | undefined> {
  try {
    return (await stat(resolveLocalTraceSegmentsDirectory(appRoot, traceId))).mtimeMs;
  } catch (error) {
    if (isMissing(error)) return undefined;
    throw error;
  }
}

export async function listLocalTraceSegments(
  appRoot: string,
  traceId: string,
): Promise<string[] | undefined> {
  const entries = await listEntries(resolveLocalTraceSegmentsDirectory(appRoot, traceId));
  return entries
    ?.filter((entry) => entry.isFile() && SPAN_FILE_PATTERN.test(entry.name))
    .map((entry) => entry.name)
    .sort((left, right) => left.localeCompare(right));
}

export async function readLocalTraceSegment(
  appRoot: string,
  traceId: string,
  fileName: string,
): Promise<LocalTraceSpan[]> {
  const path = join(resolveLocalTraceSegmentsDirectory(appRoot, traceId), fileName);
  try {
    if ((await stat(path)).size > MAX_SEGMENT_BYTES) return [];
    return parseLocalTraceSegment(await readFile(path, "utf8"), traceId);
  } catch {
    return [];
  }
}

export async function listLocalTraces(appRoot: string): Promise<LocalTrace[]> {
  const traces: LocalTrace[] = [];
  for (const traceId of await listLocalTraceIds(appRoot)) {
    const fileNames = await listLocalTraceSegments(appRoot, traceId).catch(() => undefined);
    if (fileNames === undefined) continue;
    const spans = new Map<string, LocalTraceSpan>();
    for (const fileName of fileNames)
      for (const span of await readLocalTraceSegment(appRoot, traceId, fileName))
        if (!spans.has(span.spanId)) spans.set(span.spanId, span);
    if (spans.size > 0) traces.push(assembleLocalTrace(traceId, [...spans.values()]));
  }
  return traces.sort(
    (left, right) =>
      compareTimes(right.startTimeNs, left.startTimeNs) ||
      left.traceId.localeCompare(right.traceId),
  );
}

export function compareLocalTraceSpans(left: LocalTraceSpan, right: LocalTraceSpan): number {
  return (
    compareTimes(left.startTimeNs, right.startTimeNs) ||
    compareTimes(left.endTimeNs, right.endTimeNs) ||
    left.name.localeCompare(right.name) ||
    left.spanId.localeCompare(right.spanId)
  );
}

export function assembleLocalTrace(traceId: string, spans: readonly LocalTraceSpan[]): LocalTrace {
  const ordered = [...spans].sort(compareLocalTraceSpans);
  const conversationIds = definedValues(
    ordered.map((span) => traceStringAttribute(span, "gen_ai.conversation.id")),
  );
  const startTimeNs = ordered[0]?.startTimeNs ?? 0n;
  return {
    agentName: definedValues(ordered.map((span) => traceStringAttribute(span, "agent.name")))[0],
    conversationId: conversationIds[0],
    conversationIds,
    endTimeNs: ordered.reduce(
      (end, span) => (span.endTimeNs > end ? span.endTimeNs : end),
      startTimeNs,
    ),
    spans: ordered,
    startTimeNs,
    traceId,
  };
}

export function describeLocalTraceSpan(span: LocalTraceSpan): string[] {
  const details: string[] = [];
  const text = (key: string): string | undefined => {
    const value = span.attributes[key];
    return typeof value === "string" ? value : undefined;
  };
  const scalar = (key: string): string | number | undefined => {
    const value = span.attributes[key];
    return typeof value === "string" || typeof value === "number" ? value : undefined;
  };
  const turnId = text("agent.turn.id");
  const step = scalar("agent.step.index");
  const attempt = scalar("agent.step.attempt");
  const actionName = text("agent.action.name");
  const model = traceModelName(span);
  if (isAgentTurnSpan(span) && turnId !== undefined) details.push(turnId);
  if (span.name === "agent.step" && step !== undefined)
    details.push(`step ${step}${attempt === undefined ? "" : `, attempt ${attempt}`}`);
  if (span.name === "agent.action" && actionName !== undefined)
    details.push(`${text("agent.action.kind") ?? "action"}: ${actionName}`);
  if (model !== undefined && span.name.includes("do")) details.push(`model ${model}`);
  return details;
}

function parseNanos(value: unknown): bigint | undefined {
  if (typeof value !== "string" && typeof value !== "number") return undefined;
  try {
    const parsed = BigInt(value);
    return parsed >= 0n && parsed <= MAX_UINT64 ? parsed : undefined;
  } catch {
    return undefined;
  }
}

const recordsOf = (value: unknown): Record<string, unknown>[] =>
  Array.isArray(value) ? value.filter(isRecord) : [];

function parseAnyValue(value: Record<string, unknown>): unknown {
  for (const key of ["stringValue", "boolValue", "intValue", "doubleValue"] as const)
    if (key in value) return value[key];
  const values = isRecord(value.arrayValue) ? value.arrayValue.values : undefined;
  return Array.isArray(values) ? recordsOf(values).map(parseAnyValue) : undefined;
}

function parseAttributes(value: unknown): Record<string, unknown> {
  const attributes: Record<string, unknown> = {};
  for (const entry of recordsOf(value)) {
    if (typeof entry.key !== "string" || !isRecord(entry.value)) continue;
    const parsed = parseAnyValue(entry.value);
    if (parsed !== undefined) attributes[entry.key] = parsed;
  }
  return attributes;
}

function parseEvents(value: unknown): LocalTraceSpanEvent[] {
  const events: LocalTraceSpanEvent[] = [];
  for (const entry of recordsOf(value)) {
    const timeNs = parseNanos(entry.timeUnixNano);
    if (typeof entry.name !== "string" || timeNs === undefined) continue;
    events.push({ attributes: parseAttributes(entry.attributes), name: entry.name, timeNs });
  }
  return events.sort(
    (left, right) => compareTimes(left.timeNs, right.timeNs) || left.name.localeCompare(right.name),
  );
}

function parseSpan(
  raw: Record<string, unknown>,
  traceId: string,
  scope: string | undefined,
): LocalTraceSpan | undefined {
  const startTimeNs = parseNanos(raw.startTimeUnixNano);
  const endTimeNs = parseNanos(raw.endTimeUnixNano);
  if (
    raw.traceId !== traceId ||
    typeof raw.name !== "string" ||
    typeof raw.spanId !== "string" ||
    !SPAN_ID_PATTERN.test(raw.spanId) ||
    startTimeNs === undefined ||
    endTimeNs === undefined ||
    endTimeNs < startTimeNs
  )
    return undefined;
  const status = isRecord(raw.status) ? raw.status : {};
  return {
    attributes: parseAttributes(raw.attributes),
    endTimeNs,
    events: parseEvents(raw.events),
    kind: typeof raw.kind === "number" ? raw.kind : undefined,
    name: raw.name,
    parentSpanId:
      typeof raw.parentSpanId === "string" && SPAN_ID_PATTERN.test(raw.parentSpanId)
        ? raw.parentSpanId
        : undefined,
    scope,
    spanId: raw.spanId,
    startTimeNs,
    statusCode:
      typeof status.code === "number" ? status.code : status.code === "STATUS_CODE_ERROR" ? 2 : 0,
    statusMessage:
      typeof status.message === "string" && status.message.length > 0 ? status.message : undefined,
    traceId,
  };
}

export function parseLocalTraceSegment(content: string, expectedTraceId: string): LocalTraceSpan[] {
  let request: unknown;
  try {
    request = JSON.parse(content);
  } catch {
    return [];
  }
  if (!isRecord(request)) return [];
  return recordsOf(request.resourceSpans).flatMap((resource) =>
    recordsOf(resource.scopeSpans).flatMap((scoped) => {
      const scope =
        isRecord(scoped.scope) && typeof scoped.scope.name === "string"
          ? scoped.scope.name
          : undefined;
      return recordsOf(scoped.spans).flatMap((raw) => {
        const span = parseSpan(raw, expectedTraceId, scope);
        return span === undefined ? [] : [span];
      });
    }),
  );
}
