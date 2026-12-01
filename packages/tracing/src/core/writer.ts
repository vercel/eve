import { intersectCapture, withoutDeclinedContent } from "./content-policy.js";
import type {
  ActiveOperation,
  AgentTelemetry,
  Attributes,
  CaptureDecision,
  ExecutionContext,
  PreparedSpan,
  SpanWriter,
  TraceErrorHandler,
  TraceReference,
} from "./types.js";

export interface TraceOperation extends SpanWriter {
  readonly capture: CaptureDecision;
  readonly finished: boolean;
  run<T>(execute: () => T): T;
  narrow(capture: CaptureDecision): void;
}

export function runTraceContext<T>(
  telemetry: Pick<AgentTelemetry, "run" | "suppressed">,
  operation: ActiveOperation,
  execute: () => T,
  host?: ExecutionContext,
): T {
  let entered = false;
  try {
    return telemetry.run(
      operation,
      () => {
        entered = true;
        return execute();
      },
      host,
    );
  } catch (error) {
    if (entered) throw error;
    if (telemetry.suppressed !== undefined) {
      try {
        return telemetry.suppressed(() => {
          entered = true;
          return execute();
        });
      } catch (inner) {
        if (entered) throw inner;
      }
    }
    return execute();
  }
}

export function createSpanWriter(input: {
  telemetry: Pick<AgentTelemetry, "startSpan" | "run" | "suppressed">;
  onError?: TraceErrorHandler;
}) {
  function safely<T>(
    execute: () => T,
    phase: "start" | "complete" = "complete",
    reference?: TraceReference,
  ): T | undefined {
    try {
      return execute();
    } catch (error) {
      try {
        input.onError?.(error, { phase, reference });
      } catch {}
      return undefined;
    }
  }

  function start(
    span: PreparedSpan,
    capture: CaptureDecision,
    host?: ExecutionContext,
    reserved?: TraceReference,
  ): TraceOperation {
    const attributes = (withoutDeclinedContent(span.attributes, capture) ??
      span.attributes) as Attributes;
    const writer = capture.emit
      ? safely(
          () =>
            input.telemetry.startSpan(
              { ...span, attributes },
              { reference: reserved, context: host },
            ),
          "start",
          reserved,
        )
      : undefined;
    const reference = writer?.reference ?? {
      traceId: "0".repeat(32),
      spanId: "0".repeat(16),
      traceFlags: 0,
    };
    let finished = false;
    return {
      reference,
      get capture() {
        return capture;
      },
      get finished() {
        return finished;
      },
      narrow(next) {
        capture = intersectCapture(capture, next);
      },
      setAttribute(key, value) {
        const permitted = withoutDeclinedContent({ [key]: value }, capture);
        if (!finished && (permitted === undefined || key in permitted))
          safely(() =>
            writer?.setAttribute(
              key,
              permitted === undefined ? value : (permitted[key] as typeof value),
            ),
          );
      },
      addEvent(name, attrs, timeMs) {
        if (!finished)
          safely(() =>
            writer?.addEvent(
              name,
              attrs === undefined
                ? undefined
                : ((withoutDeclinedContent(attrs, capture) ?? attrs) as Attributes),
              timeMs,
            ),
          );
      },
      fail(error, type) {
        if (!finished)
          safely(() =>
            writer?.fail(
              capture.recordOutputs ? error : undefined,
              type ?? (error instanceof Error ? error.name : undefined),
            ),
          );
      },
      setStatus(code) {
        if (!finished) safely(() => writer?.setStatus(code));
      },
      end(timeMs) {
        if (finished) return;
        finished = true;
        safely(() => writer?.end(timeMs));
      },
      run: (execute) =>
        finished
          ? execute()
          : runTraceContext(
              input.telemetry,
              { type: span.type, reference, capture },
              execute,
              host,
            ),
    };
  }

  return {
    start,
    startReserved: (
      span: PreparedSpan,
      reference: TraceReference,
      capture: CaptureDecision,
      host?: ExecutionContext,
    ) => start(span, capture, host, reference),
  };
}
