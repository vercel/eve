import {
  ROOT_CONTEXT,
  SpanKind,
  SpanStatusCode,
  context,
  createContextKey,
  createTraceState,
  trace,
  type Context,
  type Span,
  type SpanContext,
  type TracerProvider,
} from "@opentelemetry/api";
import { withCapture } from "../capture.js";
import { activeOperation, intersectCapture } from "../core/content-policy.js";
import type {
  ActiveOperation,
  AgentTelemetry,
  Attributes,
  ExecutionContext,
  OutputMapping,
  PreparedSpan,
  SpanWriter,
  TraceReference,
} from "../core/types.js";
import { AgentSpanIdGenerator } from "./otel-ids.js";
import {
  boundedTraceError,
  contentAttribute,
  textContentAttribute,
  truncateTelemetryText,
} from "./serialization.js";

const ACTIVE_OPERATION = createContextKey("agent.tracing.active-operation");
const SUPPRESS_TRACING_KEY = createContextKey("OpenTelemetry SDK Context Key SUPPRESS_TRACING");
const AGENT_RUNS_SCOPE = "vercel.ai.tracing";

/** Returns `context` with a capture decision that allows or declines recording error content, such as exception messages, for spans started under it. */
export function withErrorContent<T extends { setValue(key: symbol, value: unknown): T }>(
  ctx: T,
  allowed: boolean,
): T {
  return withCapture(ctx, { emit: true, recordInputs: allowed, recordOutputs: allowed });
}

/**
 * Returns the agent tracing operation active in an OpenTelemetry context, defaulting to the current one,
 * or `undefined` outside any operation. Use it to read the active span's reference and capture decision
 * from spans the host runs itself.
 */
export function activeTraceOperation(
  host: Pick<Context, "getValue"> = context.active(),
): ActiveOperation | undefined {
  return typeof host.getValue === "function"
    ? (host.getValue(ACTIVE_OPERATION) as ActiveOperation | undefined)
    : undefined;
}

const otelReference = (reference: TraceReference): SpanContext => ({
  ...reference,
  traceState:
    reference.tracestate === undefined ? undefined : createTraceState(reference.tracestate),
});

const portableReference = (reference: SpanContext): TraceReference => ({
  traceId: reference.traceId,
  spanId: reference.spanId,
  traceFlags: reference.traceFlags,
  isRemote: reference.isRemote,
  tracestate: reference.traceState?.serialize(),
});

function recordAgentSpanError(span: Span, error: unknown, errorType?: string): void {
  span.setAttribute(
    "error.type",
    truncateTelemetryText(errorType ?? (error instanceof Error ? error.name : "_OTHER"), 128),
  );
  const wrapped = error !== undefined && !(error instanceof Error);
  if (wrapped) {
    const serialized = contentAttribute(error);
    const message =
      typeof error === "object" && error !== null ? Reflect.get(error, "message") : undefined;
    const detail =
      typeof error === "string"
        ? textContentAttribute(error)
        : typeof message === "string"
          ? textContentAttribute(serialized === undefined ? message : `${message}\n${serialized}`)
          : serialized;
    if (detail !== undefined) error = new Error(detail);
  }
  if (error instanceof Error) {
    const bounded = boundedTraceError(error);
    if (wrapped && errorType !== undefined) bounded.name = truncateTelemetryText(errorType, 128);
    span.recordException(bounded);
    span.setStatus({ code: SpanStatusCode.ERROR, message: bounded.message });
  } else {
    span.setStatus({ code: SpanStatusCode.ERROR });
  }
}

const DEFAULT_MAPPING: OutputMapping = {
  attributes(_span, attributes) {
    const env = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process
      ?.env;
    const runId = attributes["agent.run.id"];
    return env?.VERCEL_ENV !== undefined &&
      typeof runId === "string" &&
      attributes["vercel.session_id"] === undefined
      ? { ...attributes, "vercel.session_id": runId }
      : attributes;
  },
  link: (_span, link) => ({ "agent.link.type": link.relationship }),
};

export const telemetryTracerProviders = new WeakMap<AgentTelemetry, () => TracerProvider>();

/** Options for `otelTelemetry`. */
export interface OtelTelemetryOptions {
  /** Defaults to the global tracer provider. */
  readonly provider?: TracerProvider;
  /**
   * Generator installed on `provider`. Required for durable tracing so a span
   * started in a later process carries the ID its children already reference.
   */
  readonly idGenerator?: AgentSpanIdGenerator;
  /** Defaults to recording every trace. */
  readonly samplesTrace?: (
    traceId: string,
    operation: { name: string; attributes: Attributes },
  ) => boolean;
  /** Replaces the default mapping, which adds `vercel.session_id` on Vercel. */
  readonly mapping?: OutputMapping;
  /** Defaults to `vercel.ai.tracing`, a scope Vercel Agent Runs reads. Another name keeps the spans out of Agent Runs. */
  readonly tracerName?: string;
  /** Recorded as the spans' instrumentation scope version. */
  readonly tracerVersion?: string;
  /** Override the provider's lifecycle, for example to flush metric readers too. */
  readonly forceFlush?: () => Promise<void>;
  readonly shutdown?: () => Promise<void>;
}

/** OpenTelemetry implementation of {@link AgentTelemetry}. */
export function otelTelemetry(options: OtelTelemetryOptions = {}): AgentTelemetry {
  const provider = () => options.provider ?? trace.getTracerProvider();
  const mapping = options.mapping ?? DEFAULT_MAPPING;
  const { idGenerator } = options;

  const lifecycle = (method: "forceFlush" | "shutdown") =>
    options[method] ??
    (async () => {
      const selected = provider();
      const current =
        (selected as TracerProvider & { getDelegate?(): TracerProvider }).getDelegate?.() ??
        selected;
      const callback = (
        current as TracerProvider & { forceFlush?(): Promise<void>; shutdown?(): Promise<void> }
      )[method];
      if (callback === undefined)
        throw new Error(`The tracer provider does not support ${method}.`);
      await callback.call(current);
    });

  function start(span: PreparedSpan, executionContext?: ExecutionContext): SpanWriter {
    const base = (executionContext as Context | undefined) ?? ROOT_CONTEXT;
    const parentCtx =
      span.root || span.parent === undefined
        ? base
        : trace.setSpan(base, trace.wrapSpanContext(otelReference(span.parent)));
    const recorded = provider()
      .getTracer(options.tracerName ?? AGENT_RUNS_SCOPE, options.tracerVersion)
      .startSpan(
        span.name,
        {
          attributes: mapping.attributes(span, span.attributes),
          kind: span.kind === undefined ? undefined : SpanKind[span.kind],
          root: span.root,
          startTime: span.startTimeMs,
          links: span.links?.map((link) => ({
            context: otelReference(link.context),
            attributes: mapping.link(span, link),
          })),
        },
        parentCtx,
      );
    return {
      reference: portableReference(recorded.spanContext()),
      setAttribute(key, value) {
        for (const [name, mapped] of Object.entries(mapping.attributes(span, { [key]: value })))
          if (mapped !== undefined) recorded.setAttribute(name, mapped);
      },
      addEvent: (name, attributes, timeMs) => {
        recorded.addEvent(name, attributes, timeMs);
      },
      fail: (error, errorType) => recordAgentSpanError(recorded, error, errorType),
      setStatus: (code) => {
        recorded.setStatus({ code: SpanStatusCode[code] });
      },
      end: (timeMs) => {
        recorded.end(timeMs);
      },
    };
  }

  const telemetry: AgentTelemetry = {
    startSpan(span, { reference, context: host } = {}) {
      if (reference === undefined || idGenerator === undefined) return start(span, host);
      const writer = idGenerator.withTraceId(reference.traceId, () =>
        idGenerator.withSpanId(reference.spanId, () => start(span, host)),
      );
      if (
        writer.reference.spanId !== reference.spanId ||
        writer.reference.traceId !== reference.traceId
      )
        throw new Error("The tracer provider must use the telemetry's ID generator.");
      return writer;
    },
    active: () => activeTraceOperation(),
    activeSpan(host) {
      const span = trace.getSpan((host as Context | undefined) ?? context.active());
      return span === undefined ? undefined : portableReference(span.spanContext());
    },
    suppressed: (execute) =>
      context.with(
        withErrorContent(ROOT_CONTEXT.setValue(SUPPRESS_TRACING_KEY, true), false),
        execute,
      ),
    run(operation, execute, executionContext) {
      let capture = intersectCapture(operation.capture, activeTraceOperation()?.capture);
      let active = trace.setSpan(
        (executionContext as Context | undefined) ?? context.active(),
        trace.wrapSpanContext(otelReference(operation.reference)),
      );
      capture = intersectCapture(
        capture,
        (active.getValue(ACTIVE_OPERATION) as ActiveOperation | undefined)?.capture,
      );
      active = withCapture(
        active.setValue(ACTIVE_OPERATION, activeOperation(operation, capture)),
        capture,
      );
      if (!capture.emit || (operation.reference.traceFlags & 1) === 0)
        active = active.setValue(SUPPRESS_TRACING_KEY, true);
      return context.with(active, execute);
    },
    samples: (traceId, span) =>
      options.samplesTrace?.(traceId, {
        name: span.name,
        attributes: mapping.attributes(span, span.attributes),
      }) ?? true,
    ids: idGenerator && {
      traceId: (key) => idGenerator.deriveTraceId(key),
      spanId: (key) => idGenerator.deriveSpanId(key),
    },
    forceFlush: lifecycle("forceFlush"),
    shutdown: lifecycle("shutdown"),
  };
  telemetryTracerProviders.set(telemetry, provider);
  return telemetry;
}
