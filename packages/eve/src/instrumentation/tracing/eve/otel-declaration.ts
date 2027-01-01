import { OTLPHttpJsonTraceExporter, OTLPHttpProtoTraceExporter } from "@vercel/otel";
import { PROVIDER, type InstrumentationProvider } from "#instrumentation/provider.js";
import type { InstrumentationModelStartedInput } from "#instrumentation/public-types.js";
import type { JsonObject } from "#shared/json.js";
import {
  isOtelDeclaration,
  otel,
  type OtelDeclaration,
  type OtelOptions,
} from "#instrumentation/otel-value.js";
import { batchSpanProcessor } from "#instrumentation/tracing/eve/batch-span-processor.js";
import { contentFilteringProcessor } from "#instrumentation/tracing/eve/content-span-processor.js";
import { vercelRuntimeSpanProcessor } from "#instrumentation/tracing/eve/vercel-runtime-span-exporter.js";
import type {
  MetricReader,
  SpanExporter,
  SpanProcessor,
  OtelConfiguration,
  SpanProcessorOrName as SpanProcessorSetting,
} from "#instrumentation/tracing/eve/otel-configuration.js";
import { createLogger, formatError } from "#context/logging.js";
import type { TraceCapturePolicy } from "#shared/trace-policy.js";
export type {
  TraceCaptureContext,
  TraceCapturePolicy,
  TracePolicyDecision,
} from "#shared/trace-policy.js";
import type { SpanExportPolicy } from "#instrumentation/tracing/eve/span-export-policy.js";

export type {
  SpanAttributeDecision,
  SpanExportAttributeValue,
  SpanExportContext,
  SpanExportDecision,
  SpanExportPolicy,
} from "#instrumentation/tracing/eve/span-export-policy.js";

export { isOtelDeclaration, otel, type OtelDeclaration, type OtelOptions };

const log = createLogger("tracing.export");

const OTEL_INTEGRATION = Symbol.for("eve.instrumentation.otel-integration");
const OTEL_MANAGED = Symbol.for("eve.instrumentation.otel-managed");

/**
 * Options shared by trace destinations, such as `agentRunsIntegration()` and `otelIntegration()`:
 * the export policies that filter spans before they leave for that destination.
 */
export interface ManagedTraceOptions {
  /** One destination policy, or policies applied in declaration order before export. */
  readonly exportPolicy?: SpanExportPolicy | readonly SpanExportPolicy[];
}

/** Where one `otelIntegration()` sends spans and metrics. */
export interface OtelIntegrationOptions extends ManagedTraceOptions {
  /** Merged into the pipeline in declaration order. */
  readonly spanProcessors?: readonly SpanProcessor[];
  /** Wrapped in eve's batching processor and appended after `spanProcessors`. */
  readonly traceExporter?: SpanExporter;
  /**
   * Metric readers collected into the process's one meter provider in
   * declaration order. Without any, the meter provider is not created and
   * `metrics.getMeter()` returns a no-op meter. Readers come from the app's
   * own `@opentelemetry/sdk-metrics` install.
   */
  readonly metricReaders?: readonly MetricReader[];
  /**
   * Contributes runtime context that the AI SDK merges into telemetry spans
   * for each model call. Child spans inherit the values, so a destination can
   * stamp channel or auth identity onto every span in the turn.
   *
   * Synchronous: the harness collects from every destination before the model
   * call, so a return that is not a plain object is dropped (warning-only).
   * Keys beginning with `eve.` are reserved and dropped. Return `undefined`
   * to contribute nothing.
   */
  readonly runtimeContext?: (input: InstrumentationModelStartedInput) => JsonObject | undefined;
}

/** One declared destination. A process may have as many as it has files. */
export interface OtelIntegration extends InstrumentationProvider {
  readonly [OTEL_INTEGRATION]: true;
  readonly [OTEL_MANAGED]?: true;
  readonly envTraceFallback?: {
    readonly exportPolicy?: SpanExportPolicy | readonly SpanExportPolicy[];
  };
  readonly metricReaders: readonly MetricReader[];
  readonly runtimeContext?: (input: InstrumentationModelStartedInput) => JsonObject | undefined;
  readonly spanProcessors: readonly SpanProcessorSetting[];
}

/**
 * Declares one destination for this agent's traces.
 *
 * A `traceExporter` is wrapped in eve's batching processor, which is what makes
 * the one-line form of a hosted backend enough. Pass `spanProcessors` instead
 * when the destination needs its own batching, sampling, or filtering.
 *
 * The export policy wraps every processor here, an author's included: they are
 * this destination, and nothing beneath the policy sees what it removes.
 */
export function otelIntegration(options: OtelIntegrationOptions = {}): OtelIntegration {
  return createOtelIntegration(options);
}

/** @internal */
export function managedOtelIntegration(options: OtelIntegrationOptions = {}): OtelIntegration {
  return { ...createOtelIntegration(options), [OTEL_MANAGED]: true };
}

function parseOtlpHeaders(raw: string | undefined): Record<string, string> {
  const headers: Record<string, string> = {};
  if (raw === undefined || raw.trim().length === 0) return headers;
  for (const entry of raw.split(",")) {
    const separator = entry.indexOf("=");
    if (separator <= 0) continue;
    const rawKey = entry.slice(0, separator).trim();
    const rawValue = entry.slice(separator + 1).trim();
    if (rawKey.length === 0) continue;
    let key = rawKey;
    let value = rawValue;
    try {
      key = decodeURIComponent(rawKey);
      value = decodeURIComponent(rawValue);
    } catch {}
    headers[key] = value;
  }
  return headers;
}

function buildEnvOtlpTraceExporter(
  env: Readonly<Record<string, string | undefined>> = process.env,
): SpanExporter | undefined {
  const tracesEndpoint = env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT?.trim();
  const baseEndpoint = env.OTEL_EXPORTER_OTLP_ENDPOINT?.trim();
  const url =
    tracesEndpoint !== undefined && tracesEndpoint.length > 0
      ? tracesEndpoint
      : baseEndpoint !== undefined && baseEndpoint.length > 0
        ? `${baseEndpoint.replace(/\/+$/u, "")}/v1/traces`
        : undefined;
  if (url === undefined) return undefined;

  const headers = {
    ...parseOtlpHeaders(env.OTEL_EXPORTER_OTLP_HEADERS),
    ...parseOtlpHeaders(env.OTEL_EXPORTER_OTLP_TRACES_HEADERS),
  };
  const protocol = (
    env.OTEL_EXPORTER_OTLP_TRACES_PROTOCOL?.trim() ||
    env.OTEL_EXPORTER_OTLP_PROTOCOL?.trim() ||
    "http/protobuf"
  ).toLowerCase();
  const config = Object.keys(headers).length > 0 ? { headers, url } : { url };
  if (protocol === "http/json") return new OTLPHttpJsonTraceExporter(config);
  if (protocol === "http/protobuf") return new OTLPHttpProtoTraceExporter(config);
  log.warn(
    `Skipping OTEL_EXPORTER_OTLP_ENDPOINT trace exporter fallback: unsupported protocol "${protocol}". Use "http/protobuf" or "http/json", or pass an explicit traceExporter.`,
    { protocol, url },
  );
  return undefined;
}

function createOtelIntegration(options: OtelIntegrationOptions): OtelIntegration {
  assertNoRemovedContentOptions(options);
  const declared = options.spanProcessors ?? [];
  const spanProcessors =
    options.traceExporter === undefined
      ? declared
      : [
          ...declared,
          batchSpanProcessor(options.traceExporter, {
            diagnostic: (message, details) =>
              log.warn(message, {
                ...details,
                error: details.error === undefined ? undefined : formatError(details.error),
              }),
          }),
        ];
  const metricReaders = options.metricReaders ?? [];
  const eligibleForEnvTraceFallback =
    options.traceExporter === undefined &&
    declared.length === 0 &&
    metricReaders.length === 0 &&
    options.runtimeContext === undefined;

  return {
    [OTEL_INTEGRATION]: true,
    [PROVIDER]: true,
    ...(eligibleForEnvTraceFallback && {
      envTraceFallback: { exportPolicy: options.exportPolicy },
    }),
    metricReaders,
    runtimeContext: options.runtimeContext,
    spanProcessors: spanProcessors.map((processor) =>
      contentFilteringProcessor(processor, options.exportPolicy),
    ),
  };
}

/** @internal */
export function agentRunsIntegration(options: ManagedTraceOptions = {}): OtelIntegration {
  assertNoRemovedContentOptions(options);
  return {
    [OTEL_INTEGRATION]: true,
    [OTEL_MANAGED]: true,
    [PROVIDER]: true,
    metricReaders: [],
    spanProcessors: [contentFilteringProcessor(vercelRuntimeSpanProcessor(), options.exportPolicy)],
  };
}

function assertNoRemovedContentOptions(options: object): void {
  if (!Object.hasOwn(options, "recordInputs") && !Object.hasOwn(options, "recordOutputs")) return;
  throw new Error(
    "OpenTelemetry destination options no longer support `recordInputs` or `recordOutputs`. Use an `exportPolicy` span decision with `{ redact: true, inputs: true }`, `{ redact: true, outputs: true }`, or both.",
  );
}

export function isOtelIntegration(value: unknown): value is OtelIntegration {
  return (
    typeof value === "object" &&
    value !== null &&
    (value as Partial<OtelIntegration>)[OTEL_INTEGRATION] === true
  );
}

export interface OtelHarnessSettings {
  readonly functionId?: string;
  readonly traceChannelRequests: boolean;
  readonly tracePolicy?: TraceCapturePolicy;
}

export type RuntimeContextResolver = (
  input: InstrumentationModelStartedInput,
) => JsonObject | undefined;

export interface CollectedOtel {
  readonly declared: boolean;
  readonly configuration: OtelConfiguration;
  readonly runtimeContextResolvers: readonly RuntimeContextResolver[];
  readonly settings: OtelHarnessSettings;
}

/** @internal */
export function collectOtelPipeline(values: readonly unknown[]): CollectedOtel {
  const spanProcessors: SpanProcessorSetting[] = [];
  const metricReaders: MetricReader[] = [];
  const runtimeContextResolvers: RuntimeContextResolver[] = [];
  let declaration: OtelDeclaration | undefined;
  let declared = false;
  let hasUserSpanProcessors = false;
  let envTraceFallback:
    | { readonly exportPolicy?: SpanExportPolicy | readonly SpanExportPolicy[] }
    | undefined;

  for (const value of values) {
    if (isOtelIntegration(value)) {
      declared = true;
      spanProcessors.push(...value.spanProcessors);
      if (value[OTEL_MANAGED] !== true && value.spanProcessors.length > 0) {
        hasUserSpanProcessors = true;
      }
      metricReaders.push(...value.metricReaders);
      if (value.runtimeContext !== undefined) {
        runtimeContextResolvers.push(value.runtimeContext);
      }
      if (
        value[OTEL_MANAGED] !== true &&
        envTraceFallback === undefined &&
        value.envTraceFallback !== undefined
      ) {
        envTraceFallback = value.envTraceFallback;
      }
      continue;
    }
    if (!isOtelDeclaration(value)) continue;
    if (declaration !== undefined) {
      throw new Error(
        "Instrumentation declares `otel()` more than once. One process has one OpenTelemetry tracer provider, so it has one resource, one sampler, and one propagator set — declare them in a single `otel()`.",
      );
    }
    declared = true;
    declaration = value;
  }

  if (!hasUserSpanProcessors && envTraceFallback !== undefined) {
    const exporter = buildEnvOtlpTraceExporter();
    if (exporter !== undefined) {
      spanProcessors.push(
        contentFilteringProcessor(
          batchSpanProcessor(exporter, {
            diagnostic: (message, details) =>
              log.warn(message, {
                ...details,
                error: details.error === undefined ? undefined : formatError(details.error),
              }),
          }),
          envTraceFallback.exportPolicy,
        ),
      );
    }
  }

  const options = declaration?.options ?? {};
  const settings: OtelHarnessSettings = {
    functionId: options.functionId,
    traceChannelRequests: options.traceChannelRequests === true,
  };
  if (options.tracePolicy !== undefined) {
    Object.assign(settings, { tracePolicy: options.tracePolicy });
  }
  return {
    declared,
    configuration: {
      instrumentations: options.instrumentations,
      metricReaders: metricReaders.length > 0 ? metricReaders : undefined,
      propagators: options.propagators,
      ...(options.redactSpanAttributes !== undefined && {
        redactSpanAttributes: options.redactSpanAttributes,
      }),
      resource: options.resource,
      sampler: options.sampler,
      spanProcessors,
    },
    runtimeContextResolvers,
    settings,
  };
}
