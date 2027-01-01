import { getErrorMessage } from "@ai-sdk/provider";
import {
  type Attributes,
  type AttributeValue,
  type Span,
  SpanStatusCode,
  trace,
} from "@opentelemetry/api";
import { currentCapture } from "@vercel/agent-runs";
import { truncateTelemetryText } from "@vercel/agent-runs/otel";

import { coreHost, type TelemetryHost } from "#context/core-host.js";
import { renderLogFields } from "#context/logging.js";
import {
  activeSpanAttributeRedactor,
  applySpanAttributeRedactor,
} from "#instrumentation/tracing/eve/content-span-processor.js";
import type {
  SpanAttributeRedactor,
  SpanAttributeValue,
} from "#instrumentation/tracing/eve/otel-configuration.js";
import { isObject } from "#shared/guards.js";

const MAX_INSPECT_STRING_LENGTH = 8 * 1024;
const MAX_INSPECT_ARRAY_LENGTH = 100;
const MAX_DETAIL_BYTES = 16 * 1024;
const INSPECT_DEPTH = 10;
const TRUNCATED_DETAIL_MARKER = "<…truncated>";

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

function formatDetail(
  value: unknown,
  depth: number,
  ancestors: readonly object[],
  state: { clipped: boolean },
): string {
  if (typeof value === "string") {
    let clipped = value;
    if (value.length > MAX_INSPECT_STRING_LENGTH) {
      state.clipped = true;
      clipped = `${value.slice(0, MAX_INSPECT_STRING_LENGTH)}…`;
    }
    return depth === 0 ? clipped : JSON.stringify(clipped);
  }
  if (typeof value === "bigint") return `${value}n`;
  if (typeof value === "function") return `[Function ${value.name || "(anonymous)"}]`;
  if (typeof value !== "object" || value === null) return String(value);
  if (ancestors.includes(value)) return "[Circular]";
  if (depth > INSPECT_DEPTH) {
    state.clipped = true;
    return Array.isArray(value) ? "[Array]" : "[Object]";
  }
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
    const rendered = "raw" in item ? item.raw : formatDetail(item.value, depth + 1, nested, state);
    return `${indent}${key && `${key}: `}${rendered}`;
  });
  if (isArray && value.length > MAX_INSPECT_ARRAY_LENGTH) {
    state.clipped = true;
    body.push(`${indent}... ${value.length - MAX_INSPECT_ARRAY_LENGTH} more`);
  }
  const head = value instanceof Error ? errorHeadline(value) : "";
  const [open, close] = isArray ? ["[", "]"] : ["{", "}"];
  if (body.length === 0) return head || `${open}${close}`;
  return `${head && `${head} `}${open}\n${body.join(",\n")}\n${"  ".repeat(depth)}${close}`;
}

function truncateDetail(value: string, maxBytes: number): string {
  const { read } = new TextEncoder().encodeInto(value, new Uint8Array(maxBytes));
  return read === value.length ? value : `${value.slice(0, read)}${TRUNCATED_DETAIL_MARKER}`;
}

function formatErrorDetail(error: unknown): { readonly clipped: boolean; readonly text: string } {
  const state = { clipped: false };
  const text = formatDetail(error, 0, [], state);
  return { clipped: state.clipped, text };
}

function inspectErrorDetail(error: unknown): string {
  const detail = formatErrorDetail(error);
  const bounded = truncateDetail(detail.text, MAX_DETAIL_BYTES);
  return detail.clipped && !bounded.endsWith(TRUNCATED_DETAIL_MARKER)
    ? `${bounded}${TRUNCATED_DETAIL_MARKER}`
    : bounded;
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

function toOtelAttributeValue(value: SpanAttributeValue): AttributeValue {
  return (Array.isArray(value) ? [...value] : value) as AttributeValue;
}

function resolveSpanAttributeRedactor(): SpanAttributeRedactor | undefined {
  const hostTelemetry = coreHost().telemetry;
  return activeSpanAttributeRedactor() ?? hostTelemetry?.redactSpanAttributes?.bind(hostTelemetry);
}

function readSpanName(span: Span): string {
  const rawName = (span as { readonly name?: unknown }).name;
  return typeof rawName === "string" ? rawName : "";
}

function redactErrorText(
  redact: SpanAttributeRedactor | undefined,
  key: string,
  value: string,
  spanName: string,
): string | undefined {
  if (redact === undefined) return value;
  const redacted = applySpanAttributeRedactor(redact, key, value, spanName);
  if (redacted === undefined) return undefined;
  return typeof redacted === "string" ? redacted : formatSpanEventFieldValue(redacted);
}

function redactAndBoundText(
  redact: SpanAttributeRedactor | undefined,
  key: string,
  value: string,
  spanName: string,
  bound: (text: string) => string,
): string | undefined {
  const redacted = redactErrorText(redact, key, value, spanName);
  if (redacted === undefined) return undefined;
  return bound(redacted);
}

interface SpanErrorInput {
  readonly message: string;
  readonly name: string;
  readonly stack?: string;
  readonly stackClipped?: boolean;
  readonly stackMaxBytes?: number;
  readonly stackMaxChars?: number;
}

function emitErrorOnSpan(span: Span, input: SpanErrorInput): void {
  const redact = resolveSpanAttributeRedactor();
  const spanName = readSpanName(span);
  const statusMessage = redactAndBoundText(
    redact,
    "otel.status_description",
    input.message,
    spanName,
    (text) => truncateTelemetryText(text, 4096),
  );
  const exceptionMessage = redactAndBoundText(
    redact,
    "exception.message",
    input.message,
    spanName,
    (text) => truncateTelemetryText(text, 4096),
  );
  const exceptionType = redactAndBoundText(redact, "exception.type", input.name, spanName, (text) =>
    truncateTelemetryText(text, 128),
  );
  const exceptionStack =
    input.stack === undefined || (redact !== undefined && input.stackClipped === true)
      ? undefined
      : redactAndBoundText(redact, "exception.stacktrace", input.stack, spanName, (text) =>
          input.stackMaxBytes !== undefined
            ? truncateDetail(text, input.stackMaxBytes)
            : truncateTelemetryText(text, input.stackMaxChars ?? 8192),
        );

  span.setStatus(
    statusMessage === undefined
      ? { code: SpanStatusCode.ERROR }
      : { code: SpanStatusCode.ERROR, message: statusMessage },
  );
  if (exceptionMessage !== undefined) {
    span.recordException({
      message: exceptionMessage,
      ...(exceptionType !== undefined && { name: exceptionType }),
      ...(exceptionStack !== undefined && { stack: exceptionStack }),
    });
  } else if (exceptionType !== undefined) {
    span.recordException({
      name: exceptionType,
      ...(exceptionStack !== undefined && { stack: exceptionStack }),
    });
  } else if (exceptionStack !== undefined) {
    span.addEvent("exception", { "exception.stacktrace": exceptionStack });
  }
}

function boundSpanAttributeValue(value: SpanAttributeValue): SpanAttributeValue {
  if (typeof value === "string") {
    return truncateTelemetryText(value, MAX_SPAN_EVENT_FIELD_CHARS);
  }
  if (Array.isArray(value)) {
    return value.map((item) =>
      typeof item === "string" ? truncateTelemetryText(item, MAX_SPAN_EVENT_FIELD_CHARS) : item,
    ) as SpanAttributeValue;
  }
  return value;
}

function boundSpanEventFields(
  fields: Readonly<Record<string, unknown>>,
  spanName: string,
): Attributes {
  const rendered = renderLogFields(fields);
  const redact = resolveSpanAttributeRedactor();
  const out: Record<string, AttributeValue> = {};
  let count = 0;
  for (const [key, value] of Object.entries(rendered)) {
    if (count >= MAX_SPAN_EVENT_FIELDS) break;
    if (value === null || value === undefined) continue;
    const rawValue: string | number | boolean =
      typeof value === "string" || typeof value === "number" || typeof value === "boolean"
        ? value
        : formatSpanEventFieldValue(value);
    if (redact === undefined) {
      out[key] =
        typeof rawValue === "string"
          ? truncateTelemetryText(rawValue, MAX_SPAN_EVENT_FIELD_CHARS)
          : rawValue;
    } else {
      const redacted = applySpanAttributeRedactor(redact, key, rawValue, spanName);
      if (redacted !== undefined) {
        out[key] = toOtelAttributeValue(boundSpanAttributeValue(redacted));
      }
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
  const message = error instanceof Error ? error.message : getErrorMessage(error);
  const name = error instanceof Error ? error.name : "Error";
  const detail = formatErrorDetail(error);

  emitErrorOnSpan(span, {
    message,
    name,
    stack: detail.text,
    stackClipped: detail.clipped,
    stackMaxBytes: MAX_DETAIL_BYTES,
  });
}

export const eveLoggingTelemetrySink: TelemetryHost = {
  inspectError: inspectErrorDetail,
  redactsErrorContent: () => currentCapture()?.recordOutputs === false,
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
      const detail = typeof error.detail === "string" ? error.detail : undefined;
      emitErrorOnSpan(span, {
        message: error.message,
        name: typeof error.name === "string" ? error.name : "Error",
        stack: detail,
        stackClipped: detail !== undefined && detail.endsWith(TRUNCATED_DETAIL_MARKER),
        stackMaxChars: 8192,
      });
      return;
    }

    const spanName = readSpanName(span);
    span.addEvent(
      truncateTelemetryText(message, MAX_SPAN_EVENT_MESSAGE_CHARS),
      fields ? boundSpanEventFields(fields, spanName) : undefined,
    );
  },
};
