import { PROVIDER, type InstrumentationProvider } from "#instrumentation/provider.js";
import type {
  PropagatorOrName as PropagatorSetting,
  SamplerOrName as SamplerSetting,
  SpanAttributeRedactor,
} from "#instrumentation/tracing/eve/otel-configuration.js";
import type { TraceCapturePolicy } from "#shared/trace-policy.js";

/**
 * The process-wide OpenTelemetry settings, declared by `otel()`.
 *
 * Everything here is a singleton, which is why it is one file: a process has
 * one tracer provider, so it has one resource, one sampler, and one propagator
 * set. Destinations are the plural half and live in `otelIntegration()`.
 *
 * `contextManager` is deliberately absent: eve's span nesting depends on it.
 */
export interface OtelOptions {
  /**
   * The function identifier attached to telemetry spans
   * (`ai.telemetry.functionId`). Defaults to the agent name.
   */
  readonly functionId?: string;
  /**
   * Whether to emit an eve-owned HTTP `SERVER` span around each channel
   * request. For a one-to-one delivery, the activation remains a separate
   * trace root and links to this span; when disabled, it links to any
   * already-active upstream request or function span instead. Defaults to
   * `false`.
   */
  readonly traceChannelRequests?: boolean;
  /**
   * Process-wide trace and content decision. Boolean returns preserve the
   * existing audience-aware behavior; explicit decisions can disable emission
   * or select input and output capture independently for any audience.
   * Defaults to emitting every audience, with content only for public
   * conversations or development. Explicit content decisions override defaults
   * for the evaluated audience, but destination settings can only narrow them.
   * For a trusted remote trace, eve evaluates this policy against the immutable
   * origin audience and intersects it with the parent's effective ceiling, so every
   * hop can only narrow capture. It never changes what lifecycle instrumentation
   * receives. A thrown error rejects trace production without silencing
   * lifecycle providers. The policy may be invoked more than once
   * while a new session is being prepared, so it must be deterministic for
   * consistent results.
   * Unless `experimental.workflow.retention` is explicit, the session's
   * resolved decision also selects Workflow retention: both content directions
   * use the World's default; dropped traces or either excluded direction
   * request deletion on completion. This also removes completed transcripts,
   * but does not delete exported traces.
   */
  readonly tracePolicy?: TraceCapturePolicy;
  /**
   * Resource attributes merged into eve's own, which already carry the
   * service name.
   */
  readonly resource?: Readonly<Record<string, unknown>>;
  /**
   * Head sampling, and it is global: it decides whether a span is created at
   * all, so it thins eve's own sinks and the `traceparent` eve propagates
   * along with your exporters. To thin one backend only, drop spans in a
   * processor.
   */
  readonly sampler?: SamplerSetting;
  /** Composed into one propagator. All inject; the first to extract wins. Defaults to `auto`. */
  readonly propagators?: readonly PropagatorSetting[];
  /**
   * OpenTelemetry `Instrumentation` instances passed through to
   * `registerOTel` before the server entry loads. Disabled by default.
   * Keep packages that rely on Node.js module hooks in
   * `build.externalDependencies` and out of instrumentation modules' import
   * graphs so they load after registration.
   */
  readonly instrumentations?: readonly unknown[];
  /**
   * Optional hook invoked for every span attribute before export. Return a
   * replacement value to redact or transform the attribute, or `undefined` to
   * drop the attribute from the exported span.
   */
  readonly redactSpanAttributes?: SpanAttributeRedactor;
}

const OTEL_DECLARATION = Symbol.for("eve.instrumentation.otel");

/**
 * The declared OpenTelemetry pipeline settings. eve collects this before
 * building the tracer provider, so it is a value rather than a side effect.
 */
export interface OtelDeclaration extends InstrumentationProvider {
  readonly [OTEL_DECLARATION]: true;
  readonly options: OtelOptions;
}

/**
 * Declares the process-wide OpenTelemetry settings.
 *
 * Export it from `agent/instrumentation/otel.ts`. Omitting the file is the
 * common case: eve registers the pipeline for whatever destinations are
 * declared beside it, and this only names what those destinations share.
 */
export function otel(options: OtelOptions = {}): OtelDeclaration {
  return { [OTEL_DECLARATION]: true, [PROVIDER]: true, options };
}

export function isOtelDeclaration(value: unknown): value is OtelDeclaration {
  return (
    typeof value === "object" &&
    value !== null &&
    (value as Partial<OtelDeclaration>)[OTEL_DECLARATION] === true
  );
}
