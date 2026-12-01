import { readdir, readFile, stat } from "node:fs/promises";
import { join } from "node:path";

import { isAgentActivationSpan } from "#tracing/local/inspection.js";
import {
  resolveLocalTraceSchemaDirectory,
  resolveLocalTraceSegmentsDirectory,
} from "#tracing/local/trace-span-processor.js";

const TRACE_ID_PATTERN = /^[0-9a-f]{32}$/u;
const SPAN_ID_PATTERN = /^[0-9a-f]{16}$/u;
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

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const isMissing = (e: unknown): boolean => (e as NodeJS.ErrnoException).code === "ENOENT";

export async function listLocalTraceIds(appRoot: string): Promise<string[]> {
  try {
    const entries = await readdir(resolveLocalTraceSchemaDirectory(appRoot), {
      withFileTypes: true,
    });
    return entries
      .filter((e) => e.isDirectory() && TRACE_ID_PATTERN.test(e.name))
      .map((e) => e.name);
  } catch (e) {
    if (isMissing(e)) return [];
    throw e;
  }
}

export async function readLocalTraceActivityMs(
  appRoot: string,
  traceId: string,
): Promise<number | undefined> {
  try {
    return (await stat(resolveLocalTraceSegmentsDirectory(appRoot, traceId))).mtimeMs;
  } catch (e) {
    if (isMissing(e)) return undefined;
    throw e;
  }
}

export async function listLocalTraceSegments(
  appRoot: string,
  traceId: string,
): Promise<string[] | undefined> {
  try {
    const entries = await readdir(resolveLocalTraceSegmentsDirectory(appRoot, traceId), {
      withFileTypes: true,
    });
    return entries
      .filter((e) => e.isFile() && SPAN_FILE_PATTERN.test(e.name))
      .map((e) => e.name)
      .sort((a, b) => a.localeCompare(b));
  } catch (e) {
    if (isMissing(e)) return undefined;
    throw e;
  }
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
  return traces.sort((a, b) =>
    a.startTimeNs === b.startTimeNs
      ? a.traceId.localeCompare(b.traceId)
      : a.startTimeNs > b.startTimeNs
        ? -1
        : 1,
  );
}

export const compareLocalTraceSpans = (a: LocalTraceSpan, b: LocalTraceSpan): number =>
  a.startTimeNs !== b.startTimeNs
    ? a.startTimeNs < b.startTimeNs
      ? -1
      : 1
    : a.endTimeNs !== b.endTimeNs
      ? a.endTimeNs < b.endTimeNs
        ? -1
        : 1
      : a.name.localeCompare(b.name) || a.spanId.localeCompare(b.spanId);

export function assembleLocalTrace(traceId: string, spans: readonly LocalTraceSpan[]): LocalTrace {
  const ordered = [...spans].sort(compareLocalTraceSpans);
  const convIds = new Set<string>();
  let agentName: string | undefined;
  let startTimeNs = ordered[0]!.startTimeNs;
  let endTimeNs = 0n;
  for (const s of ordered) {
    if (s.startTimeNs < startTimeNs) startTimeNs = s.startTimeNs;
    if (s.endTimeNs > endTimeNs) endTimeNs = s.endTimeNs;
    const cid = s.attributes["gen_ai.conversation.id"];
    if (typeof cid === "string" && cid.length > 0) convIds.add(cid);
    if (
      agentName === undefined &&
      typeof s.attributes["agent.name"] === "string" &&
      s.attributes["agent.name"].length > 0
    )
      agentName = s.attributes["agent.name"];
  }
  const conversationIds = [...convIds];
  return {
    agentName,
    endTimeNs,
    conversationId: conversationIds[0],
    conversationIds,
    spans: ordered,
    startTimeNs,
    traceId,
  };
}

export function describeLocalTraceSpan(span: LocalTraceSpan): string[] {
  const details: string[] = [];
  const a = span.attributes;
  const str = (k: string) => (typeof a[k] === "string" ? a[k] : undefined);
  const val = (k: string) =>
    typeof a[k] === "string" || typeof a[k] === "number" ? a[k] : undefined;
  const turnId = str("agent.turn.id");
  const stepIndex = val("agent.step.index");
  const attempt = val("agent.step.attempt");
  const actionName = str("agent.action.name");
  const model = str("agent.model.id") ?? str("gen_ai.request.model");
  if (isAgentTurnSpan(span) && turnId !== undefined) details.push(turnId);
  if (span.name === "agent.step" && stepIndex !== undefined)
    details.push(
      `step ${String(stepIndex)}${attempt === undefined ? "" : `, attempt ${String(attempt)}`}`,
    );
  if (span.name === "agent.action" && actionName !== undefined)
    details.push(`${str("agent.action.kind") ?? "action"}: ${actionName}`);
  if (model !== undefined && span.name.includes("do")) details.push(`model ${model}`);
  return details;
}

export const isAgentTurnSpan = (span: LocalTraceSpan): boolean => isAgentActivationSpan(span);

function parseNanos(value: unknown): bigint | undefined {
  if (typeof value !== "string" && typeof value !== "number") return undefined;
  try {
    const parsed = BigInt(value);
    return parsed >= 0n && parsed <= MAX_UINT64 ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function parseAnyValue(value: Record<string, unknown>): unknown {
  for (const key of ["stringValue", "boolValue", "intValue", "doubleValue"] as const)
    if (key in value) return value[key];
  if (isRecord(value.arrayValue) && Array.isArray(value.arrayValue.values))
    return value.arrayValue.values.filter(isRecord).map(parseAnyValue);
  return undefined;
}

function parseAttributes(value: unknown): Record<string, unknown> {
  if (!Array.isArray(value)) return {};
  const attrs: Record<string, unknown> = {};
  for (const entry of value) {
    if (!isRecord(entry) || typeof entry.key !== "string" || !isRecord(entry.value)) continue;
    const parsed = parseAnyValue(entry.value);
    if (parsed !== undefined) attrs[entry.key] = parsed;
  }
  return attrs;
}

export function parseLocalTraceSegment(content: string, expectedTraceId: string): LocalTraceSpan[] {
  try {
    const req = JSON.parse(content) as unknown;
    if (!isRecord(req) || !Array.isArray(req.resourceSpans)) return [];
    const spans: LocalTraceSpan[] = [];
    for (const resource of req.resourceSpans) {
      if (!isRecord(resource) || !Array.isArray(resource.scopeSpans)) continue;
      for (const scoped of resource.scopeSpans) {
        if (!isRecord(scoped) || !Array.isArray(scoped.spans)) continue;
        const scope =
          isRecord(scoped.scope) && typeof scoped.scope.name === "string"
            ? scoped.scope.name
            : undefined;
        for (const raw of scoped.spans) {
          if (
            !isRecord(raw) ||
            raw.traceId !== expectedTraceId ||
            typeof raw.spanId !== "string" ||
            !SPAN_ID_PATTERN.test(raw.spanId) ||
            typeof raw.name !== "string"
          )
            continue;
          const startTimeNs = parseNanos(raw.startTimeUnixNano);
          const endTimeNs = parseNanos(raw.endTimeUnixNano);
          if (startTimeNs === undefined || endTimeNs === undefined || endTimeNs < startTimeNs)
            continue;
          const events: LocalTraceSpanEvent[] = [];
          if (Array.isArray(raw.events)) {
            for (const ev of raw.events) {
              if (!isRecord(ev) || typeof ev.name !== "string") continue;
              const timeNs = parseNanos(ev.timeUnixNano);
              if (timeNs !== undefined)
                events.push({ attributes: parseAttributes(ev.attributes), name: ev.name, timeNs });
            }
            events.sort((a, b) =>
              a.timeNs === b.timeNs ? a.name.localeCompare(b.name) : a.timeNs < b.timeNs ? -1 : 1,
            );
          }
          const st = isRecord(raw.status) ? raw.status : undefined;
          spans.push({
            attributes: parseAttributes(raw.attributes),
            endTimeNs,
            events,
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
              typeof st?.code === "number" ? st.code : st?.code === "STATUS_CODE_ERROR" ? 2 : 0,
            statusMessage:
              typeof st?.message === "string" && st.message.length > 0 ? st.message : undefined,
            traceId: expectedTraceId,
          });
        }
      }
    }
    return spans;
  } catch {
    return [];
  }
}
