import { getErrorMessage } from "#compiled/@ai-sdk/provider/index.js";
import { type Span, SpanStatusCode, trace } from "#compiled/@opentelemetry/api/index.js";
import { currentCapture } from "#compiled/@vercel/agent-runs/index.js";
import { truncateTelemetryText } from "#compiled/@vercel/agent-runs/otel.js";

import type { TelemetryHost } from "#execution/core-host.js";
import { inspectError, renderLogFields } from "#internal/logging.js";
import { isObject } from "#shared/guards.js";

function isFormattedError(
  value: unknown,
): value is { message: string; name?: string; detail?: string } {
  return isObject(value) && typeof value.errorId === "string" && typeof value.message === "string";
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
      message,
      fields ? (renderLogFields(fields) as Record<string, string>) : undefined,
    );
  },
};
