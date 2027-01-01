/**
 * A `SpanProcessor`. Structural for the same reason the exporter is: the
 * instance comes from whichever `@opentelemetry/*` build the app installed, and
 * the host only ever hands it spans.
 */
export interface SpanProcessor {
  forceFlush(): Promise<void>;
  onEnd(span: unknown): void;
  onStart(span: unknown, parentContext: unknown): void;
  shutdown(): Promise<void>;
}

/** A {@link SpanProcessor}, or `"auto"` for the processor `@vercel/otel` resolves for you. */
export type SpanProcessorOrName = SpanProcessor | "auto";

export interface IdGenerator {
  generateSpanId(): string;
  generateTraceId(): string;
}

/**
 * A `SpanExporter`. Structural for the same reason the propagator is: the
 * instance comes from whichever `@opentelemetry/*` build the app installed, and
 * the host only ever hands it spans and waits for the callback.
 *
 * `code` is `ExportResultCode`: `0` succeeded, `1` failed.
 */
export interface SpanExporter {
  export(
    spans: readonly unknown[],
    resultCallback: (result: { code: number; error?: Error }) => void,
  ): void;
  forceFlush?(): Promise<void>;
  shutdown(): Promise<void>;
}

/**
 * A `TextMapPropagator`, or one of the names `@vercel/otel` resolves for you.
 * Structural rather than imported: the instance comes from whichever
 * `@opentelemetry/*` build the app installed, not from the host's.
 */
export type PropagatorOrName =
  | { inject(...args: never[]): void; extract(...args: never[]): unknown; fields(): string[] }
  | "auto"
  | "none"
  | "tracecontext"
  | "baggage";

/** A `Sampler`, or one of the names `@vercel/otel` resolves for you. */
export type SamplerOrName =
  | { shouldSample(...args: never[]): unknown; toString(): string }
  | "auto"
  | "always_off"
  | "always_on"
  | "parentbased_always_off"
  | "parentbased_always_on"
  | "parentbased_traceidratio"
  | "traceidratio";

/**
 * A `MetricReader`. Structural for the same reason the exporter is: the
 * instance comes from whichever `@opentelemetry/sdk-metrics` build the app
 * installed, and the host only ever hands it to `registerOTel`.
 */
export interface MetricReader {
  forceFlush(): Promise<void>;
  shutdown(): Promise<void>;
}

/**
 * A span attribute value: a primitive or a homogeneous array of primitives.
 */
export type SpanAttributeValue =
  | string
  | number
  | boolean
  | readonly string[]
  | readonly number[]
  | readonly boolean[];

/**
 * Context passed to a {@link SpanAttributeRedactor} for each span attribute.
 */
export interface SpanAttributeRedactionContext {
  /** Name of the span carrying the attribute. */
  readonly spanName: string;
}

/**
 * Hook invoked for every span attribute before export. Return a replacement
 * value to redact or transform the attribute, or `undefined` to drop the
 * attribute from the exported span.
 */
export type SpanAttributeRedactor = (
  key: string,
  value: SpanAttributeValue,
  context: SpanAttributeRedactionContext,
) => SpanAttributeValue | undefined;

export interface Configuration {
  readonly attributes?: Readonly<Record<string, unknown>>;
  readonly autoDetectResources?: boolean;
  readonly idGenerator?: IdGenerator;
  readonly instrumentations?: readonly unknown[];
  readonly metricReaders?: readonly MetricReader[];
  readonly propagators?: readonly PropagatorOrName[];
  readonly serviceName?: string;
  readonly spanProcessors?: readonly SpanProcessorOrName[];
  readonly traceSampler?: SamplerOrName;
}

export interface OtelConfiguration {
  readonly instrumentations?: readonly unknown[];
  readonly metricReaders?: readonly MetricReader[];
  readonly propagators?: readonly PropagatorOrName[];
  readonly redactSpanAttributes?: SpanAttributeRedactor;
  readonly resource?: Readonly<Record<string, unknown>>;
  readonly sampler?: SamplerOrName;
  readonly spanProcessors: readonly SpanProcessorOrName[];
}
