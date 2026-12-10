import { readdir, readFile, stat } from "node:fs/promises";
import { join } from "node:path";

import {
  resolveLocalTraceSchemaDirectory,
  resolveLocalTraceSegmentsDirectory,
} from "#instrumentation/tracing/local/trace-span-processor.js";
import { isAgentActivationSpan } from "#instrumentation/tracing/local/inspection.js";

const TRACE_ID_PATTERN = /^[0-9a-f]{32}$/u;
const SPAN_FILE_PATTERN = /^[0-9a-f]{16}\.otlp\.json$/u;
const MAX_SEGMENT_BYTES = 8 * 1024 * 1024;
const MAX_UINT64 = 18_446_744_073_709_551_615n;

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

export async function listLocalTraceIds(appRoot: string): Promise<string[]> {
  let entries;
  try {
    entries = await readdir(resolveLocalTraceSchemaDirectory(appRoot), { withFileTypes: true });
  } catch (error) {
    if (isMissing(error)) return [];
    throw error;
  }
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
  let entries;
  try {
    entries = await readdir(resolveLocalTraceSegmentsDirectory(appRoot, traceId), {
      withFileTypes: true,
    });
  } catch (error) {
    if (isMissing(error)) return undefined;
    throw error;
  }
  return entries
    .filter((entry) => entry.isFile() && SPAN_FILE_PATTERN.test(entry.name))
    .map((entry) => entry.name)
    .sort((left, right) => left.localeCompare(right));
}

export async function readLocalTraceSegment(
  appRoot: string,
  traceId: string,
  fileName: string,
): Promise<LocalTraceSpan[]> {
  const path = join(resolveLocalTraceSegmentsDirectory(appRoot, traceId), fileName);
  let content: string;
  try {
    if ((await stat(path)).size > MAX_SEGMENT_BYTES) return [];
    content = await readFile(path, "utf8");
  } catch {
    return [];
  }
  return parseLocalTraceSegment(content, traceId);
}

export async function listLocalTraces(appRoot: string): Promise<LocalTrace[]> {
  const traces: LocalTrace[] = [];
  for (const traceId of await listLocalTraceIds(appRoot)) {
    const trace = await readLocalTrace(appRoot, traceId).catch(() => undefined);
    if (trace !== undefined) traces.push(trace);
  }
  return traces.sort((left, right) =>
    left.startTimeNs === right.startTimeNs
      ? left.traceId.localeCompare(right.traceId)
      : left.startTimeNs > right.startTimeNs
        ? -1
        : 1,
  );
}

async function readLocalTrace(appRoot: string, traceId: string): Promise<LocalTrace | undefined> {
  const fileNames = await listLocalTraceSegments(appRoot, traceId);
  if (fileNames === undefined) return undefined;
  const spans = new Map<string, LocalTraceSpan>();
  for (const fileName of fileNames) {
    for (const span of await readLocalTraceSegment(appRoot, traceId, fileName)) {
      if (!spans.has(span.spanId)) spans.set(span.spanId, span);
    }
  }
  if (spans.size === 0) return undefined;
  return assembleLocalTrace(traceId, [...spans.values()]);
}

export function compareLocalTraceSpans(left: LocalTraceSpan, right: LocalTraceSpan): number {
  if (left.startTimeNs !== right.startTimeNs) return left.startTimeNs < right.startTimeNs ? -1 : 1;
  if (left.endTimeNs !== right.endTimeNs) return left.endTimeNs < right.endTimeNs ? -1 : 1;
  return left.name.localeCompare(right.name) || left.spanId.localeCompare(right.spanId);
}

export function assembleLocalTrace(traceId: string, spans: readonly LocalTraceSpan[]): LocalTrace {
  const ordered = [...spans].sort(compareLocalTraceSpans);
  const attributes = ordered.map((span) => span.attributes);
  const conversationIds = distinctAttributes(attributes, "gen_ai.conversation.id");
  return {
    agentName: firstAttribute(attributes, "agent.name"),
    endTimeNs: ordered.reduce(
      (value, span) => (span.endTimeNs > value ? span.endTimeNs : value),
      0n,
    ),
    conversationId: conversationIds[0],
    conversationIds,
    spans: ordered,
    startTimeNs: ordered.reduce(
      (value, span) => (span.startTimeNs < value ? span.startTimeNs : value),
      ordered[0]!.startTimeNs,
    ),
    traceId,
  };
}

export function describeLocalTraceSpan(span: LocalTraceSpan): string[] {
  const details: string[] = [];
  const turnId = stringSpanAttribute(span, "agent.turn.id");
  const stepIndex = valueSpanAttribute(span, "agent.step.index");
  const attempt = valueSpanAttribute(span, "agent.step.attempt");
  const actionKind = stringSpanAttribute(span, "agent.action.kind");
  const actionName = stringSpanAttribute(span, "agent.action.name");
  const model =
    stringSpanAttribute(span, "agent.model.id") ??
    stringSpanAttribute(span, "gen_ai.request.model");
  if (isAgentTurnSpan(span) && turnId !== undefined) {
    details.push(turnId);
  }
  if (span.name === "agent.step" && stepIndex !== undefined) {
    details.push(
      `step ${String(stepIndex)}${attempt === undefined ? "" : `, attempt ${String(attempt)}`}`,
    );
  }
  if (span.name === "agent.action" && actionName !== undefined) {
    details.push(`${actionKind ?? "action"}: ${actionName}`);
  }
  if (model !== undefined && span.name.includes("do")) {
    details.push(`model ${model}`);
  }
  return details;
}

export function isAgentTurnSpan(span: LocalTraceSpan): boolean {
  return isAgentActivationSpan(span);
}

export function parseLocalTraceSegment(content: string, expectedTraceId: string): LocalTraceSpan[] {
  try {
    const request = JSON.parse(content) as unknown;
    if (!isRecord(request) || !Array.isArray(request.resourceSpans)) return [];
    const spans: LocalTraceSpan[] = [];
    for (const resource of request.resourceSpans) {
      if (!isRecord(resource) || !Array.isArray(resource.scopeSpans)) continue;
      for (const scoped of resource.scopeSpans) {
        if (!isRecord(scoped) || !Array.isArray(scoped.spans)) continue;
        const scope =
          isRecord(scoped.scope) && typeof scoped.scope.name === "string"
            ? scoped.scope.name
            : undefined;
        for (const rawSpan of scoped.spans) {
          const span = parseLocalTraceSpan(rawSpan, expectedTraceId, scope);
          if (span !== undefined) spans.push(span);
        }
      }
    }
    return spans;
  } catch {
    return [];
  }
}

function parseLocalTraceSpan(
  raw: unknown,
  expectedTraceId: string,
  scope?: string,
): LocalTraceSpan | undefined {
  if (!isRecord(raw)) return undefined;
  if (
    raw.traceId !== expectedTraceId ||
    typeof raw.spanId !== "string" ||
    !/^[0-9a-f]{16}$/u.test(raw.spanId) ||
    typeof raw.name !== "string"
  ) {
    return undefined;
  }
  const startTimeNs = parseNanos(raw.startTimeUnixNano);
  const endTimeNs = parseNanos(raw.endTimeUnixNano);
  if (startTimeNs === undefined || endTimeNs === undefined || endTimeNs < startTimeNs)
    return undefined;
  return {
    attributes: parseAttributes(raw.attributes),
    endTimeNs,
    events: parseEvents(raw.events),
    kind: typeof raw.kind === "number" ? raw.kind : undefined,
    name: raw.name,
    parentSpanId:
      typeof raw.parentSpanId === "string" && /^[0-9a-f]{16}$/u.test(raw.parentSpanId)
        ? raw.parentSpanId
        : undefined,
    scope,
    spanId: raw.spanId,
    startTimeNs,
    statusCode: parseStatusCode(raw.status),
    statusMessage: parseStatusMessage(raw.status),
    traceId: expectedTraceId,
  };
}

function parseEvents(value: unknown): LocalTraceSpanEvent[] {
  if (!Array.isArray(value)) return [];
  const events: LocalTraceSpanEvent[] = [];
  for (const entry of value) {
    if (!isRecord(entry) || typeof entry.name !== "string") continue;
    const timeNs = parseNanos(entry.timeUnixNano);
    if (timeNs === undefined) continue;
    events.push({ attributes: parseAttributes(entry.attributes), name: entry.name, timeNs });
  }
  return events.sort((left, right) =>
    left.timeNs === right.timeNs
      ? left.name.localeCompare(right.name)
      : left.timeNs < right.timeNs
        ? -1
        : 1,
  );
}

function parseAttributes(value: unknown): Record<string, unknown> {
  if (!Array.isArray(value)) return {};
  const attributes: Record<string, unknown> = {};
  for (const entry of value) {
    if (!isRecord(entry) || typeof entry.key !== "string" || !isRecord(entry.value)) continue;
    const parsed = parseAnyValue(entry.value);
    if (parsed !== undefined) attributes[entry.key] = parsed;
  }
  return attributes;
}

function parseAnyValue(value: Record<string, unknown>): unknown {
  for (const key of ["stringValue", "boolValue", "intValue", "doubleValue"] as const) {
    if (key in value) return value[key];
  }
  if (isRecord(value.arrayValue) && Array.isArray(value.arrayValue.values)) {
    return value.arrayValue.values.filter(isRecord).map((entry) => parseAnyValue(entry));
  }
  return undefined;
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

function parseStatusCode(value: unknown): number {
  if (!isRecord(value)) return 0;
  if (typeof value.code === "number") return value.code;
  return value.code === "STATUS_CODE_ERROR" ? 2 : 0;
}

function parseStatusMessage(value: unknown): string | undefined {
  if (!isRecord(value) || typeof value.message !== "string") return undefined;
  return value.message.length === 0 ? undefined : value.message;
}

function firstAttribute(
  attributes: readonly Readonly<Record<string, unknown>>[],
  key: string,
): string | undefined {
  for (const values of attributes) {
    const value = values[key];
    if (typeof value === "string" && value.length > 0) return value;
  }
  return undefined;
}

function distinctAttributes(
  attributes: readonly Readonly<Record<string, unknown>>[],
  key: string,
): readonly string[] {
  const values = new Set<string>();
  for (const entry of attributes) {
    const value = entry[key];
    if (typeof value === "string" && value.length > 0) values.add(value);
  }
  return [...values];
}

function stringSpanAttribute(span: LocalTraceSpan, key: string): string | undefined {
  const value = span.attributes[key];
  return typeof value === "string" ? value : undefined;
}

function valueSpanAttribute(span: LocalTraceSpan, key: string): string | number | undefined {
  const value = span.attributes[key];
  return typeof value === "string" || typeof value === "number" ? value : undefined;
}

function isMissing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === "ENOENT";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
