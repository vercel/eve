import { createRequire } from "node:module";
import { join } from "node:path";

import {
  context,
  metrics,
  propagation,
  trace,
  SpanKind,
  type Context,
  type TracerProvider,
} from "#compiled/@opentelemetry/api/index.js";
import { registerOTel } from "#compiled/@vercel/otel/index.js";
import { coreHost } from "#context/core-host.js";
import {
  applySpanAttributeRedactor,
  markSpanInPlaceRedacted,
  setActiveSpanAttributeRedactor,
  withSpanAttributeRedactor,
} from "#instrumentation/tracing/eve/content-span-processor.js";
import type {
  Configuration,
  OtelConfiguration,
  SpanAttributeRedactor,
  SpanProcessor,
  SpanProcessorOrName,
} from "./otel-configuration.js";

import { AgentSpanIdGenerator } from "#compiled/@vercel/agent-runs/index.js";
import { type Attributes } from "#compiled/@vercel/agent-runs/index.js";
import { invocationName } from "#compiled/@vercel/agent-runs/otel.js";
export type SamplingOperation = { readonly name: string; readonly attributes?: Attributes };

import {
  conversationIdFromContext,
  traceSessionIdFromContext,
} from "#instrumentation/tracing/eve/conversation-context.js";
import { eveGlobal } from "#shared/eve-global.js";
import { DEVELOPMENT_WORKER_APP_ROOT_ENV } from "#internal/application/dev-environment.js";

const REGISTRATION_SPAN_NAME = "eve.otel.registration";
const REPLAY_DEDUPLICATION_LIMIT = 100_000;
const PENDING_CHILD_SPAN_LIMIT = 10_000;
const OTEL_GLOBAL_API_KEY = Symbol.for("opentelemetry.js.api.1");
const require = createRequire(import.meta.url);

interface OtelGlobalRegistry {
  readonly propagation?: unknown;
  readonly trace?: unknown;
  readonly version?: unknown;
}

function readOtelGlobalRegistry(): OtelGlobalRegistry | undefined {
  const registry = (globalThis as Record<symbol, unknown>)[OTEL_GLOBAL_API_KEY];
  return registry !== null && typeof registry === "object"
    ? (registry as OtelGlobalRegistry)
    : undefined;
}

function readExistingOtelGlobalVersion(): string | undefined {
  const version = readOtelGlobalRegistry()?.version;
  return typeof version === "string" ? version : undefined;
}

function hasExistingOtelGlobal(slot: "propagation" | "trace"): boolean {
  return Boolean(readOtelGlobalRegistry()?.[slot]);
}

function otelApiVersionMismatchError(version: string): Error {
  return new Error(
    `eve could not register OpenTelemetry because another copy of \`@opentelemetry/api\` (v${version}) already initialized the process-wide OpenTelemetry global. Install \`@opentelemetry/api\` as a direct dependency of your app so eve and your instrumentation share one \`@opentelemetry/api\` version.`,
  );
}

class RegistrationMarkerPropagator {
  #injected = false;

  extract(carrierContext: Context): Context {
    return carrierContext;
  }

  fields(): string[] {
    return [];
  }

  inject(): void {
    this.#injected = true;
  }

  isInstalled(): boolean {
    this.#injected = false;
    propagation.inject(context.active(), {}, { set: () => {} });
    return this.#injected;
  }
}

class PrivateSpanFilteringProcessor implements SpanProcessor {
  private readonly endedSpans: Set<string>;
  private readonly forwardedSpans = new Set<string>();
  private readonly pendingByParent = new Map<string, unknown[]>();
  private pendingSpanCount = 0;
  private readonly processors: readonly SpanProcessor[];
  private readonly startedSpans = new Set<string>();

  constructor(processors: readonly SpanProcessor[], endedSpans: Set<string>) {
    this.processors = processors;
    this.endedSpans = endedSpans;
  }

  async forceFlush(): Promise<void> {
    this.drainPendingSpans();
    await Promise.all(this.processors.map((processor) => processor.forceFlush()));
  }

  onEnd(span: unknown): void {
    if (isRegistrationSpan(span)) return;
    const identity = spanIdentity(span);
    if (identity !== undefined) {
      if (this.endedSpans.has(identity)) return;
      if (this.endedSpans.size >= REPLAY_DEDUPLICATION_LIMIT) {
        const oldest = this.endedSpans.values().next().value;
        if (oldest !== undefined) this.endedSpans.delete(oldest);
      }
      this.endedSpans.add(identity);
    }
    const parent = parentIdentity(span);
    if (parent !== undefined && this.startedSpans.has(parent) && !this.forwardedSpans.has(parent)) {
      const pending = this.pendingByParent.get(parent) ?? [];
      pending.push(span);
      this.pendingByParent.set(parent, pending);
      this.pendingSpanCount += 1;
      if (this.pendingSpanCount > PENDING_CHILD_SPAN_LIMIT) this.releaseOldestPendingParent();
      return;
    }
    this.forward(span, identity);
  }

  onStart(span: unknown, parentContext: unknown): void {
    if (isRegistrationSpan(span)) return;
    const mutableSpan = span as {
      readonly attributes?: Record<string, unknown>;
      setAttribute(key: string, value: string): void;
    };
    const conversationId = conversationIdFromContext(parentContext);
    if (
      conversationId !== undefined &&
      mutableSpan.attributes?.["gen_ai.conversation.id"] === undefined
    )
      mutableSpan.setAttribute("gen_ai.conversation.id", conversationId);
    const traceSessionId = traceSessionIdFromContext(parentContext);
    if (
      process.env.VERCEL_ENV !== undefined &&
      traceSessionId !== undefined &&
      mutableSpan.attributes?.["vercel.session_id"] === undefined
    )
      mutableSpan.setAttribute("vercel.session_id", traceSessionId);
    const identity = spanIdentity(span);
    if (identity !== undefined) addBounded(this.startedSpans, identity);
    for (const processor of this.processors) processor.onStart(span, parentContext);
  }

  async shutdown(): Promise<void> {
    this.drainPendingSpans();
    await Promise.all(this.processors.map((processor) => processor.shutdown()));
  }

  private drainPendingSpans(): void {
    while (this.pendingByParent.size > 0) this.releaseOldestPendingParent();
  }

  private releaseOldestPendingParent(): void {
    const parent = this.pendingByParent.keys().next().value;
    if (parent === undefined) return;
    this.releaseChildren(parent);
  }

  private releaseChildren(parent: string): void {
    const children = this.pendingByParent.get(parent);
    if (children === undefined) return;
    this.pendingByParent.delete(parent);
    this.pendingSpanCount -= children.length;
    for (const child of children) this.forward(child, spanIdentity(child));
  }

  private forward(span: unknown, identity: string | undefined): void {
    for (const processor of this.processors) processor.onEnd(span);
    if (identity === undefined) return;
    addBounded(this.forwardedSpans, identity);
    this.releaseChildren(identity);
  }
}

export function registerOtelPipeline(input: {
  readonly otel: OtelConfiguration;
  readonly serviceName: string;
}): RegisteredOtelPipeline {
  const pipeline = input.otel;
  const existingGlobalVersion = readExistingOtelGlobalVersion();
  const hadGlobalTracer = hasExistingOtelGlobal("trace");
  const hadGlobalPropagator = hasExistingOtelGlobal("propagation");
  const optionalPeerTracerProxy = captureOptionalPeerTracerProxy();
  const idGenerator = new AgentSpanIdGenerator();
  const markerPropagator = new RegistrationMarkerPropagator();
  const hostTelemetry = coreHost().telemetry;
  const redactSpanAttributes =
    pipeline.redactSpanAttributes ?? hostTelemetry?.redactSpanAttributes?.bind(hostTelemetry);
  const spanProcessors = privateSpanProcessors(pipeline.spanProcessors, redactSpanAttributes);
  const configuration: Configuration = {
    attributes: pipeline.resource,
    autoDetectResources: false,
    idGenerator,
    instrumentations: pipeline.instrumentations ?? [],
    metricReaders: pipeline.metricReaders,
    propagators: [...(pipeline.propagators ?? ["auto"]), markerPropagator],
    serviceName: input.serviceName,
    spanProcessors,
  };
  registerOTel(
    pipeline.sampler === undefined
      ? configuration
      : { ...configuration, traceSampler: pipeline.sampler },
  );

  const ownsTracer = globalTracerUses(idGenerator);
  const ownsPropagator = markerPropagator.isInstalled();
  if (!ownsTracer || !ownsPropagator) {
    rollbackRegistration({ ownsPropagator, ownsTracer });
  }
  if (!ownsTracer) {
    if (
      !hadGlobalTracer &&
      existingGlobalVersion !== undefined &&
      !hasExistingOtelGlobal("trace")
    ) {
      throw otelApiVersionMismatchError(existingGlobalVersion);
    }
    throw new Error(
      "eve could not register OpenTelemetry because another runtime already owns the global tracer provider. Remove the other `registerOTel` call, or move its exporters into eve's `otelIntegration({ spanProcessors: [...] })`.",
    );
  }
  if (!ownsPropagator) {
    if (
      !hadGlobalPropagator &&
      existingGlobalVersion !== undefined &&
      !hasExistingOtelGlobal("propagation")
    ) {
      throw otelApiVersionMismatchError(existingGlobalVersion);
    }
    throw new Error(
      "eve could not register OpenTelemetry because another runtime already owns the global propagator. Remove the other global propagator registration and declare propagators through eve's `otel()` instead.",
    );
  }
  const provider = runtimeTracerProvider();
  if (typeof provider.forceFlush !== "function" || typeof provider.shutdown !== "function") {
    rollbackRegistration({ ownsPropagator, ownsTracer });
    throw new Error("The registered OpenTelemetry tracer provider has no lifecycle methods.");
  }
  optionalPeerTracerProxy?.setDelegate(provider);
  const meterProvider = runtimeMeterProvider();
  setActiveSpanAttributeRedactor(redactSpanAttributes);
  return {
    provider: trace.getTracerProvider() as TracerProvider,
    forceFlush: async () => {
      await Promise.all([provider.forceFlush!(), meterProvider.forceFlush?.()]);
    },
    idGenerator,
    samplesTrace: (traceId, operation) => samplerAdmitsTrace(idGenerator, traceId, operation),
    shutdown: async () => {
      setActiveSpanAttributeRedactor(undefined);
      disableInstrumentations(pipeline.instrumentations);
      await Promise.all([provider.shutdown!(), meterProvider.shutdown?.()]);
    },
  };
}

function inPlaceRedactingProcessor(redact: SpanAttributeRedactor): SpanProcessor {
  return {
    forceFlush: async () => {},
    onEnd: (span) => {
      if (typeof span !== "object" || span === null) return;
      const record = span as {
        readonly attributes?: Record<string, unknown>;
        readonly name?: unknown;
      };
      if (typeof record.attributes !== "object" || record.attributes === null) return;
      const spanName = typeof record.name === "string" ? record.name : "";
      for (const [key, value] of Object.entries(record.attributes)) {
        const redacted = applySpanAttributeRedactor(redact, key, value, spanName);
        if (redacted === undefined) {
          delete record.attributes[key];
        } else if (redacted !== value) {
          record.attributes[key] = redacted;
        }
      }
      markSpanInPlaceRedacted(span);
    },
    onStart: () => {},
    shutdown: async () => {},
  };
}

function privateSpanProcessors(
  processors: readonly SpanProcessorOrName[],
  redactSpanAttributes?: SpanAttributeRedactor,
): SpanProcessorOrName[] {
  const concrete = processors.filter(isSpanProcessor);
  const named = processors.filter((processor) => !isSpanProcessor(processor));
  const result: SpanProcessorOrName[] = [];
  if (concrete.length > 0) {
    const downstream =
      redactSpanAttributes === undefined
        ? concrete
        : concrete.map((processor) => withSpanAttributeRedactor(processor, redactSpanAttributes));
    result.push(new PrivateSpanFilteringProcessor(downstream, replayDeduplicationRegistry()));
  }
  if (named.length > 0) {
    if (redactSpanAttributes !== undefined) {
      result.push(inPlaceRedactingProcessor(redactSpanAttributes));
    }
    result.push(...named);
  }
  return result;
}

function replayDeduplicationRegistry(): Set<string> {
  return eveGlobal("eve.otel.replay-deduplication", () => new Set<string>());
}

export interface RegisteredOtelPipeline {
  readonly provider: TracerProvider;
  readonly forceFlush: () => Promise<void>;
  readonly idGenerator: AgentSpanIdGenerator;
  readonly samplesTrace: (traceId: string, operation?: SamplingOperation) => boolean;
  readonly shutdown: () => Promise<void>;
}
export const registerOtel = registerOtelPipeline;

function samplerAdmitsTrace(
  idGenerator: AgentSpanIdGenerator,
  traceId: string,
  operation: SamplingOperation = { name: invocationName(undefined) },
): boolean {
  const probe = idGenerator.withTraceId(traceId, () =>
    trace.getTracer("eve.registration").startSpan(operation.name, {
      attributes: operation.attributes,
      kind: SpanKind.INTERNAL,
      root: true,
    }),
  );
  return (probe.spanContext().traceFlags & 1) === 1;
}

interface RuntimeTracerProvider {
  forceFlush(): Promise<void>;
  shutdown(): Promise<void>;
}

interface RuntimeMeterProvider {
  forceFlush(): Promise<void>;
  shutdown(): Promise<void>;
}

interface ProxyTracerProvider {
  getDelegate(): unknown;
}

function rollbackRegistration(input: {
  readonly ownsPropagator: boolean;
  readonly ownsTracer: boolean;
}): void {
  if (input.ownsPropagator) {
    (propagation as typeof propagation & { disable(): void }).disable();
  }
  if (!input.ownsTracer) return;
  const provider = runtimeTracerProvider();
  if (typeof provider.shutdown === "function") {
    try {
      void provider.shutdown().catch(() => {});
    } catch {}
  }
  (trace as typeof trace & { disable(): void }).disable();
}

function runtimeTracerProvider(): Partial<RuntimeTracerProvider> {
  const globalProvider = trace.getTracerProvider() as Partial<ProxyTracerProvider>;
  return (globalProvider.getDelegate?.() ?? globalProvider) as Partial<RuntimeTracerProvider>;
}

function runtimeMeterProvider(): Partial<RuntimeMeterProvider> {
  const globalProvider = metrics.getMeterProvider() as {
    forceFlush?: unknown;
    shutdown?: unknown;
  } | null;
  return {
    forceFlush:
      typeof globalProvider?.forceFlush === "function"
        ? () => (globalProvider as RuntimeMeterProvider).forceFlush()
        : undefined,
    shutdown:
      typeof globalProvider?.shutdown === "function"
        ? () => (globalProvider as RuntimeMeterProvider).shutdown()
        : undefined,
  };
}

function disableInstrumentations(instrumentations: readonly unknown[] | undefined): void {
  for (const instrumentation of instrumentations ?? []) {
    const disable = (instrumentation as { disable?: unknown } | null)?.disable;
    if (typeof disable !== "function") continue;
    try {
      disable.call(instrumentation);
    } catch {}
  }
}

function globalTracerUses(idGenerator: AgentSpanIdGenerator): boolean {
  const spanId = idGenerator.allocateSpanId();
  const probe = idGenerator.withSpanId(spanId, () =>
    trace.getTracer("eve.registration").startSpan(REGISTRATION_SPAN_NAME),
  );
  return probe.spanContext().spanId === spanId;
}

function isRegistrationSpan(span: unknown): boolean {
  return (
    typeof span === "object" &&
    span !== null &&
    (("name" in span && span.name === REGISTRATION_SPAN_NAME) ||
      ("instrumentationScope" in span &&
        (span.instrumentationScope as { name?: string } | undefined)?.name === "eve.registration"))
  );
}

function spanIdentity(span: unknown): string | undefined {
  if (
    typeof span !== "object" ||
    span === null ||
    !("spanContext" in span) ||
    typeof span.spanContext !== "function"
  ) {
    return undefined;
  }
  const context = span.spanContext() as { readonly spanId?: unknown; readonly traceId?: unknown };
  return typeof context.traceId === "string" && typeof context.spanId === "string"
    ? `${context.traceId}:${context.spanId}`
    : undefined;
}

function parentIdentity(span: unknown): string | undefined {
  if (typeof span !== "object" || span === null || !("parentSpanContext" in span)) {
    return undefined;
  }
  const parent = span.parentSpanContext as
    | { readonly spanId?: unknown; readonly traceId?: unknown }
    | undefined;
  return typeof parent?.traceId === "string" && typeof parent.spanId === "string"
    ? `${parent.traceId}:${parent.spanId}`
    : undefined;
}

function addBounded(values: Set<string>, value: string): void {
  if (values.size >= REPLAY_DEDUPLICATION_LIMIT) {
    const oldest = values.values().next().value;
    if (oldest !== undefined) values.delete(oldest);
  }
  values.add(value);
}

function isSpanProcessor(processor: SpanProcessorOrName): processor is SpanProcessor {
  return processor !== "auto";
}

interface OptionalPeerTracerProxy {
  setDelegate(delegate: unknown): void;
}

function captureOptionalPeerTracerProxy(): OptionalPeerTracerProxy | undefined {
  const api = requireOptionalPeerApi();
  if (api === undefined) return undefined;
  const provider = api.trace.getTracerProvider();
  return provider instanceof api.ProxyTracerProvider ? provider : undefined;
}

function requireOptionalPeerApi(): typeof import("@opentelemetry/api") | undefined {
  const appRoot = process.env[DEVELOPMENT_WORKER_APP_ROOT_ENV];
  const requirers =
    appRoot === undefined || appRoot.length === 0
      ? [require]
      : [createRequire(join(appRoot, "package.json")), require];
  for (const load of requirers) {
    try {
      return load("@opentelemetry/api") as typeof import("@opentelemetry/api");
    } catch {}
  }
  return undefined;
}
