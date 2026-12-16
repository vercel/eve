import { getErrorMessage } from "#compiled/@ai-sdk/provider/index.js";
import { type Span, SpanStatusCode, trace } from "#compiled/@opentelemetry/api/index.js";
import { currentCapture } from "#compiled/@vercel/agent-runs/index.js";
import { truncateTelemetryText } from "#compiled/@vercel/agent-runs/otel.js";

import type { TelemetryHost } from "#context/core-host.js";
import { renderLogFields } from "#context/logging.js";
import { isObject } from "#shared/guards.js";

const MAX_INSPECT_STRING_LENGTH = 8 * 1024;
const MAX_INSPECT_ARRAY_LENGTH = 100;
const MAX_DETAIL_BYTES = 16 * 1024;
const INSPECT_DEPTH = 10;

type DetailEntry =
  | readonly [string, { readonly raw: string }]
  | readonly [string, { readonly value: unknown }];

function descriptorEntry(value: object, key: string, label = key): DetailEntry | undefined {
  const desc = Object.getOwnPropertyDescriptor(value, key);
  if (desc === undefined) return undefined;
  if (desc.get !== undefined) {
    return [label, { raw: desc.set !== undefined ? "[Getter/Setter]" : "[Getter]" }];
  }
  if (desc.set !== undefined) return [label, { raw: "[Setter]" }];
  return [label, { value: desc.value }];
}

function errorHeadline(error: Error): string {
  try {
    return String(error.stack ?? `${error.name}: ${error.message}`);
  } catch {
    return "[Error]";
  }
}

function formatDetail(value: unknown, depth: number, ancestors: readonly object[]): string {
  if (typeof value === "string") {
    const clipped =
      value.length > MAX_INSPECT_STRING_LENGTH
        ? `${value.slice(0, MAX_INSPECT_STRING_LENGTH)}…`
        : value;
    return depth === 0 ? clipped : JSON.stringify(clipped);
  }
  if (typeof value === "bigint") return `${value}n`;
  if (typeof value === "function") return `[Function ${value.name || "(anonymous)"}]`;
  if (typeof value !== "object" || value === null) return String(value);
  if (ancestors.includes(value)) return "[Circular]";
  if (depth > INSPECT_DEPTH) return Array.isArray(value) ? "[Array]" : "[Object]";
  const isArray = Array.isArray(value);
  const entries: DetailEntry[] = isArray
    ? value
        .slice(0, MAX_INSPECT_ARRAY_LENGTH)
        .map((item: unknown) => ["", { value: item }] as const)
    : Object.keys(value).flatMap((key) => {
        const entry = descriptorEntry(value, key);
        return entry === undefined ? [] : [entry];
      });
  if (value instanceof AggregateError) {
    const entry = descriptorEntry(value, "errors", "[errors]");
    if (entry !== undefined) entries.unshift(entry);
  }
  if (value instanceof Error && "cause" in value) {
    const entry = descriptorEntry(value, "cause", "[cause]");
    if (entry !== undefined) entries.push(entry);
  }
  const indent = "  ".repeat(depth + 1);
  const nested = [...ancestors, value];
  const body = entries.map(([key, item]) => {
    const rendered = "raw" in item ? item.raw : formatDetail(item.value, depth + 1, nested);
    return `${indent}${key && `${key}: `}${rendered}`;
  });
  if (isArray && value.length > MAX_INSPECT_ARRAY_LENGTH) {
    body.push(`${indent}... ${value.length - MAX_INSPECT_ARRAY_LENGTH} more`);
  }
  const head = value instanceof Error ? errorHeadline(value) : "";
  const [open, close] = isArray ? ["[", "]"] : ["{", "}"];
  if (body.length === 0) return head || `${open}${close}`;
  return `${head && `${head} `}${open}\n${body.join(",\n")}\n${"  ".repeat(depth)}${close}`;
}

function truncateDetail(value: string, maxBytes: number): string {
  const { read } = new TextEncoder().encodeInto(value, new Uint8Array(maxBytes));
  return read === value.length ? value : `${value.slice(0, read)}<…truncated>`;
}

function inspectErrorDetail(error: unknown): string {
  return truncateDetail(formatDetail(error, 0, []), MAX_DETAIL_BYTES);
}

const MAX_SPAN_EVENT_MESSAGE_CHARS = 512;
const MAX_SPAN_EVENT_FIELDS = 32;
const MAX_SPAN_EVENT_FIELD_CHARS = 1024;

function isFormattedError(
  value: unknown,
): value is { message: string; name?: string; detail?: string } {
  return isObject(value) && typeof value.errorId === "string" && typeof value.message === "string";
}

function formatSpanEventFieldValue(value: unknown): string {
  if (typeof value === "string") return value;
  if (typeof value === "bigint") return value.toString();
  if (typeof value === "symbol") return value.toString();
  if (typeof value === "function") return `[Function ${value.name || "anonymous"}]`;
  try {
    const serialized = JSON.stringify(value);
    if (serialized !== undefined) return serialized;
  } catch {}
  try {
    return String(value);
  } catch {
    return "[unserializable]";
  }
}

function boundSpanEventFields(
  fields: Readonly<Record<string, unknown>>,
): Record<string, string | number | boolean> {
  const rendered = renderLogFields(fields);
  const out: Record<string, string | number | boolean> = {};
  let count = 0;
  for (const [key, value] of Object.entries(rendered)) {
    if (count >= MAX_SPAN_EVENT_FIELDS) break;
    if (value === null || value === undefined) continue;
    if (typeof value === "string") {
      out[key] = truncateTelemetryText(value, MAX_SPAN_EVENT_FIELD_CHARS);
    } else if (typeof value === "number" || typeof value === "boolean") {
      out[key] = value;
    } else {
      out[key] = truncateTelemetryText(
        formatSpanEventFieldValue(value),
        MAX_SPAN_EVENT_FIELD_CHARS,
      );
    }
    count += 1;
  }
  return out;
}

export function recordErrorOnSpan(span: Span, error: unknown): void {
  if (currentCapture()?.recordOutputs === false) {
    span.setStatus({ code: SpanStatusCode.ERROR });
    return;
  }
  const message = truncateTelemetryText(
    error instanceof Error ? error.message : getErrorMessage(error),
    4096,
  );
  const name = error instanceof Error ? truncateTelemetryText(error.name, 128) : "Error";

  span.setStatus({ code: SpanStatusCode.ERROR, message });
  span.recordException({ message, name, stack: inspectErrorDetail(error) });
}

export const eveLoggingTelemetrySink: TelemetryHost = {
  inspectError: inspectErrorDetail,
  recordErrorOnActiveSpan(message, fields) {
    const span = trace.getActiveSpan();
    if (span === undefined) return;

    const error = fields?.error;
    if (currentCapture()?.recordOutputs === false) {
      if (error instanceof Error || isFormattedError(error)) {
        span.setStatus({ code: SpanStatusCode.ERROR });
      }
      return;
    }
    if (error instanceof Error) {
      recordErrorOnSpan(span, error);
      return;
    }

    if (isFormattedError(error)) {
      const errorMessage = truncateTelemetryText(error.message, 4096);
      span.setStatus({ code: SpanStatusCode.ERROR, message: errorMessage });
      span.recordException({
        message: errorMessage,
        name: typeof error.name === "string" ? truncateTelemetryText(error.name, 128) : "Error",
        stack:
          typeof error.detail === "string" ? truncateTelemetryText(error.detail, 8192) : undefined,
      });
      return;
    }

    span.addEvent(
      truncateTelemetryText(message, MAX_SPAN_EVENT_MESSAGE_CHARS),
      fields ? boundSpanEventFields(fields) : undefined,
    );
  },
};
