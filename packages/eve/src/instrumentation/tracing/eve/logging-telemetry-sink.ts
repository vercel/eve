import { getErrorMessage } from "#compiled/@ai-sdk/provider/index.js";
import { type Span, SpanStatusCode, trace } from "#compiled/@opentelemetry/api/index.js";
import { currentCapture } from "#compiled/@vercel/agent-runs/index.js";
import { truncateTelemetryText } from "#compiled/@vercel/agent-runs/otel.js";

import type { TelemetryHost } from "#context/core-host.js";
import { inspectError, renderLogFields } from "#context/logging.js";
import { isObject } from "#shared/guards.js";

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
  span.recordException({ message, name, stack: inspectError(error) });
}

export const eveLoggingTelemetrySink: TelemetryHost = {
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
