import {
  ROOT_CONTEXT,
  SpanKind,
  SpanStatusCode,
  context,
  trace,
  createTraceState,
  createContextKey,
  type Span,
  type SpanContext,
  type Context as OtelContext,
  type TracerProvider,
} from "@opentelemetry/api";
import { recordAgentSpanError } from "./otel-error.js";
import { AgentSpanIdGenerator } from "./otel-ids.js";
import type {
  Attributes,
  AgentTelemetry,
  OutputMapping,
  PreparedSpan,
  SpanWriter,
  TraceReference,
  ExecutionContext,
  ActiveOperation,
} from "../core/types.js";
import { activeOperation, intersectCapture } from "../core/activation.js";
import { withCapture } from "../capture.js";

type Context = OtelContext;
const ACTIVE_OPERATION = createContextKey("agent.tracing.active-operation");
const SUPPRESS_TRACING_KEY = createContextKey("OpenTelemetry SDK Context Key SUPPRESS_TRACING");
const AGENT_RUNS_SCOPE = "vercel.ai.tracing";

/** Returns `context` with a capture decision that allows or declines recording error content, such as exception messages, for spans started under it. */
export function withErrorContent<T extends { setValue(key: symbol, value: unknown): T }>(
  context: T,
  allowed: boolean,
): T {
  return withCapture(context, { emit: true, recordInputs: allowed, recordOutputs: allowed });
}

function suppressTracing(context: Context): Context {
  return context.setValue(SUPPRESS_TRACING_KEY, true);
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

function parentContext(reference: TraceReference | undefined, host?: ExecutionContext): Context {
  const base = (host as Context | undefined) ?? ROOT_CONTEXT;
  return reference === undefined
    ? base
    : trace.setSpan(base, trace.wrapSpanContext(otelReference(reference)));
}

function otelReference(reference: TraceReference): SpanContext {
  return {
    ...reference,
    traceState:
      reference.tracestate === undefined ? undefined : createTraceState(reference.tracestate),
  };
}

function portableReference(reference: SpanContext): TraceReference {
  return {
    traceId: reference.traceId,
    spanId: reference.spanId,
    traceFlags: reference.traceFlags,
    isRemote: reference.isRemote,
    tracestate: reference.traceState?.serialize(),
  };
}

function mappedAttributes(
  mapping: OutputMapping | undefined,
  span: PreparedSpan,
  attributes: Attributes,
): Attributes {
  return mapping?.attributes(span, attributes) ?? attributes;
}

const DEFAULT_MAPPING: OutputMapping = {
  attributes(_span, attributes) {
    const runId = attributes["agent.run.id"];
    return onVercel() && typeof runId === "string" && attributes["vercel.session_id"] === undefined
      ? { ...attributes, "vercel.session_id": runId }
      : attributes;
  },
  link: (_span, link) => ({ "agent.link.type": link.relationship }),
};

export const telemetryTracerProviders = new WeakMap<AgentTelemetry, () => TracerProvider>();

function onVercel(): boolean {
  const env = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process
    ?.env;
  return env?.VERCEL_ENV !== undefined;
}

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
  const idGenerator = options.idGenerator;
  const liveSpans = new Map<string, Span>();
  const spanKey = (reference: TraceReference) => `${reference.traceId}:${reference.spanId}`;
  function lifecycle(method: "forceFlush" | "shutdown"): () => Promise<void> {
    return (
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
      })
    );
  }
  function start(span: PreparedSpan, executionContext?: ExecutionContext): SpanWriter {
    const recorded = provider()
      .getTracer(options.tracerName ?? AGENT_RUNS_SCOPE, options.tracerVersion)
      .startSpan(
        span.name,
        {
          attributes: mappedAttributes(mapping, span, span.attributes),
          kind: span.kind === undefined ? undefined : SpanKind[span.kind],
          root: span.root,
          startTime: span.startTimeMs,
          links: span.links?.map((link) => ({
            context: otelReference(link.context),
            attributes: mapping?.link(span, link) ?? { "agent.link.type": link.relationship },
          })),
        },
        parentContext(span.root ? undefined : span.parent, executionContext),
      );
    const reference = portableReference(recorded.spanContext());
    const key = spanKey(reference);
    liveSpans.set(key, recorded);
    return {
      reference,
      setAttribute(key, value) {
        for (const [name, mapped] of Object.entries(
          mappedAttributes(mapping, span, { [key]: value }),
        )) {
          if (mapped !== undefined) recorded.setAttribute(name, mapped);
        }
      },
      addEvent: (name, attributes, timeMs) => {
        recorded.addEvent(name, attributes, timeMs);
      },
      fail: (error, errorType) => recordAgentSpanError(recorded, error, errorType),
      setStatus: (code) => {
        recorded.setStatus({ code: SpanStatusCode[code] });
      },
      end: (timeMs) => {
        liveSpans.delete(key);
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
      ) {
        throw new Error("The tracer provider must use the telemetry's ID generator.");
      }
      return writer;
    },
    active: () => activeTraceOperation(),
    activeSpan(host) {
      const span = trace.getSpan((host as Context | undefined) ?? context.active());
      return span === undefined ? undefined : portableReference(span.spanContext());
    },
    suppressed<T>(execute: () => T): T {
      return context.with(withErrorContent(suppressTracing(ROOT_CONTEXT), false), execute);
    },
    run(operation, execute, executionContext) {
      let capture = intersectCapture(operation.capture, activeTraceOperation()?.capture);
      const live = liveSpans.get(spanKey(operation.reference));
      const activeSpan =
        live !== undefined && live.isRecording()
          ? live
          : trace.wrapSpanContext(otelReference(operation.reference));
      let active = trace.setSpan(
        (executionContext as Context | undefined) ?? context.active(),
        activeSpan,
      );
      capture = intersectCapture(
        capture,
        (active.getValue(ACTIVE_OPERATION) as ActiveOperation | undefined)?.capture,
      );
      active = active.setValue(ACTIVE_OPERATION, activeOperation(operation, capture));
      active = withCapture(active, capture);
      if (!capture.emit || (operation.reference.traceFlags & 1) === 0)
        active = suppressTracing(active);
      return context.with(active, execute);
    },
    samples: (traceId, span) =>
      options.samplesTrace?.(traceId, {
        name: span.name,
        attributes: mappedAttributes(mapping, span, span.attributes),
      }) ?? true,
    ids:
      idGenerator === undefined
        ? undefined
        : {
            traceId: (key) => idGenerator.deriveTraceId(key),
            spanId: (key) => idGenerator.deriveSpanId(key),
          },
    forceFlush: lifecycle("forceFlush"),
    shutdown: lifecycle("shutdown"),
  };
  telemetryTracerProviders.set(telemetry, provider);
  return telemetry;
}
