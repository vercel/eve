import { createRequire } from "node:module";

import {
  SpanKind,
  context,
  metrics,
  propagation,
  trace,
  type Context,
  type TracerProvider,
} from "#compiled/@opentelemetry/api/index.js";
import { AgentSpanIdGenerator, type Attributes } from "#compiled/@vercel/agent-runs/index.js";
import { invocationName } from "#compiled/@vercel/agent-runs/otel.js";
import { registerOTel } from "#compiled/@vercel/otel/index.js";
import { eveGlobal } from "#shared/eve-global.js";
import {
  conversationIdFromContext,
  traceSessionIdFromContext,
} from "#tracing/eve/conversation-context.js";
import type {
  Configuration,
  OtelConfiguration,
  SpanProcessor,
  SpanProcessorOrName,
} from "./otel-configuration.js";

export type SamplingOperation = { readonly name: string; readonly attributes?: Attributes };

export interface RegisteredOtelPipeline {
  readonly provider: TracerProvider;
  readonly forceFlush: () => Promise<void>;
  readonly idGenerator: AgentSpanIdGenerator;
  readonly samplesTrace: (traceId: string, operation?: SamplingOperation) => boolean;
  readonly shutdown: () => Promise<void>;
}

const REGISTRATION_SPAN_NAME = "eve.otel.registration";
const REPLAY_DEDUP_LIMIT = 100_000;
const PENDING_CHILD_LIMIT = 10_000;
const require = createRequire(import.meta.url);

const isSpanProcessor = (p: SpanProcessorOrName): p is SpanProcessor => p !== "auto";
const addBounded = (set: Set<string>, v: string) => {
  if (set.size >= REPLAY_DEDUP_LIMIT) set.delete(set.values().next().value!);
  set.add(v);
};

const isRegistrationSpan = (span: unknown): boolean =>
  typeof span === "object" &&
  span !== null &&
  (("name" in span && span.name === REGISTRATION_SPAN_NAME) ||
    ("instrumentationScope" in span &&
      (span.instrumentationScope as { name?: string } | undefined)?.name === "eve.registration"));

const spanIdOf = (ctx: { readonly spanId?: unknown; readonly traceId?: unknown } | undefined) =>
  typeof ctx?.traceId === "string" && typeof ctx.spanId === "string"
    ? `${ctx.traceId}:${ctx.spanId}`
    : undefined;

const spanIdentity = (span: unknown) =>
  typeof span === "object" &&
  span !== null &&
  "spanContext" in span &&
  typeof span.spanContext === "function"
    ? spanIdOf(span.spanContext() as { spanId?: unknown; traceId?: unknown })
    : undefined;

const parentIdentity = (span: unknown) =>
  typeof span === "object" && span !== null && "parentSpanContext" in span
    ? spanIdOf(span.parentSpanContext as { spanId?: unknown; traceId?: unknown } | undefined)
    : undefined;

class RegistrationMarkerPropagator {
  #injected = false;
  extract = (ctx: Context) => ctx;
  fields = () => [] as string[];
  inject = () => {
    this.#injected = true;
  };
  isInstalled(): boolean {
    this.#injected = false;
    propagation.inject(context.active(), {}, { set: () => {} });
    return this.#injected;
  }
}

class PrivateSpanFilteringProcessor implements SpanProcessor {
  readonly #processors: readonly SpanProcessor[];
  readonly #ended: Set<string>;
  readonly #forwarded = new Set<string>();
  readonly #pendingByParent = new Map<string, unknown[]>();
  readonly #started = new Set<string>();
  #pendingCount = 0;

  constructor(processors: readonly SpanProcessor[], ended: Set<string>) {
    this.#processors = processors;
    this.#ended = ended;
  }

  onStart(span: unknown, parentContext: unknown): void {
    if (isRegistrationSpan(span)) return;
    const s = span as {
      readonly attributes?: Record<string, unknown>;
      setAttribute(k: string, v: string): void;
    };
    const cid = conversationIdFromContext(parentContext);
    if (cid !== undefined && s.attributes?.["gen_ai.conversation.id"] === undefined)
      s.setAttribute("gen_ai.conversation.id", cid);
    const sid = traceSessionIdFromContext(parentContext);
    if (
      process.env.VERCEL_ENV !== undefined &&
      sid !== undefined &&
      s.attributes?.["vercel.session_id"] === undefined
    )
      s.setAttribute("vercel.session_id", sid);
    const id = spanIdentity(span);
    if (id !== undefined) addBounded(this.#started, id);
    for (const p of this.#processors) p.onStart(span, parentContext);
  }

  onEnd(span: unknown): void {
    if (isRegistrationSpan(span)) return;
    const id = spanIdentity(span);
    if (id !== undefined) {
      if (this.#ended.has(id)) return;
      addBounded(this.#ended, id);
    }
    const parent = parentIdentity(span);
    if (parent !== undefined && this.#started.has(parent) && !this.#forwarded.has(parent)) {
      const pending = this.#pendingByParent.get(parent) ?? [];
      pending.push(span);
      this.#pendingByParent.set(parent, pending);
      if (++this.#pendingCount > PENDING_CHILD_LIMIT) this.#releaseOldest();
      return;
    }
    this.#forward(span, id);
  }

  async forceFlush(): Promise<void> {
    while (this.#pendingByParent.size > 0) this.#releaseOldest();
    await Promise.all(this.#processors.map((p) => p.forceFlush()));
  }

  async shutdown(): Promise<void> {
    while (this.#pendingByParent.size > 0) this.#releaseOldest();
    await Promise.all(this.#processors.map((p) => p.shutdown()));
  }

  #releaseOldest(): void {
    const parent = this.#pendingByParent.keys().next().value;
    if (parent !== undefined) this.#releaseChildren(parent);
  }

  #releaseChildren(parent: string): void {
    const children = this.#pendingByParent.get(parent);
    if (children === undefined) return;
    this.#pendingByParent.delete(parent);
    this.#pendingCount -= children.length;
    for (const child of children) this.#forward(child, spanIdentity(child));
  }

  #forward(span: unknown, id: string | undefined): void {
    for (const p of this.#processors) p.onEnd(span);
    if (id !== undefined) {
      addBounded(this.#forwarded, id);
      this.#releaseChildren(id);
    }
  }
}

function runtimeTracerProvider() {
  const gp = trace.getTracerProvider() as { getDelegate?(): unknown };
  return (gp.getDelegate?.() ?? gp) as {
    forceFlush?: () => Promise<void>;
    shutdown?: () => Promise<void>;
  };
}

function rollback(ownsPropagator: boolean, ownsTracer: boolean): void {
  if (ownsPropagator) (propagation as typeof propagation & { disable(): void }).disable();
  if (!ownsTracer) return;
  const p = runtimeTracerProvider();
  try {
    void p.shutdown?.().catch(() => {});
  } catch {}
  (trace as typeof trace & { disable(): void }).disable();
}

export function registerOtelPipeline(input: {
  readonly otel: OtelConfiguration;
  readonly serviceName: string;
}): RegisteredOtelPipeline {
  const pipeline = input.otel;
  let peerProxy: { setDelegate(d: unknown): void } | undefined;
  try {
    const api = require("@opentelemetry/api") as typeof import("@opentelemetry/api");
    const p = api.trace.getTracerProvider();
    if (p instanceof api.ProxyTracerProvider) peerProxy = p;
  } catch {}

  const idGenerator = new AgentSpanIdGenerator();
  const marker = new RegistrationMarkerPropagator();
  const concrete = pipeline.spanProcessors.filter(isSpanProcessor);
  let spanProcessors: SpanProcessorOrName[];
  if (concrete.length === 0) {
    spanProcessors = [...pipeline.spanProcessors];
  } else {
    const filtering = new PrivateSpanFilteringProcessor(
      concrete,
      eveGlobal("eve.otel.replay-deduplication", () => new Set<string>()),
    );
    let inserted = false;
    spanProcessors = pipeline.spanProcessors.flatMap<SpanProcessorOrName>((p) => {
      if (!isSpanProcessor(p)) return [p];
      if (inserted) return [];
      inserted = true;
      return [filtering];
    });
  }

  const config: Configuration = {
    attributes: pipeline.resource,
    autoDetectResources: false,
    idGenerator,
    instrumentations: pipeline.instrumentations ?? [],
    metricReaders: pipeline.metricReaders,
    propagators: [...(pipeline.propagators ?? ["auto"]), marker],
    serviceName: input.serviceName,
    spanProcessors,
    ...(pipeline.sampler !== undefined && { traceSampler: pipeline.sampler }),
  };
  registerOTel(config);

  const probeId = idGenerator.allocateSpanId();
  const ownsTracer =
    idGenerator
      .withSpanId(probeId, () =>
        trace.getTracer("eve.registration").startSpan(REGISTRATION_SPAN_NAME),
      )
      .spanContext().spanId === probeId;
  const ownsPropagator = marker.isInstalled();
  if (!ownsTracer || !ownsPropagator) rollback(ownsPropagator, ownsTracer);
  if (!ownsTracer)
    throw new Error(
      "eve could not register OpenTelemetry because another runtime already owns the global tracer provider. Remove the other `registerOTel` call, or move its exporters into eve's `otelIntegration({ spanProcessors: [...] })`.",
    );
  if (!ownsPropagator)
    throw new Error(
      "eve could not register OpenTelemetry because another runtime already owns the global propagator. Remove the other global propagator registration and declare propagators through eve's `otel()` instead.",
    );

  const provider = runtimeTracerProvider();
  if (typeof provider.forceFlush !== "function" || typeof provider.shutdown !== "function") {
    rollback(ownsPropagator, ownsTracer);
    throw new Error("The registered OpenTelemetry tracer provider has no lifecycle methods.");
  }
  peerProxy?.setDelegate(provider);
  const mp = metrics.getMeterProvider() as {
    forceFlush?: () => Promise<void>;
    shutdown?: () => Promise<void>;
  } | null;

  return {
    provider: trace.getTracerProvider() as TracerProvider,
    idGenerator,
    samplesTrace(traceId, op = { name: invocationName(undefined) }) {
      const probe = idGenerator.withTraceId(traceId, () =>
        trace.getTracer("eve.registration").startSpan(op.name, {
          attributes: op.attributes,
          kind: SpanKind.INTERNAL,
          root: true,
        }),
      );
      return (probe.spanContext().traceFlags & 1) === 1;
    },
    async forceFlush() {
      await Promise.all([
        provider.forceFlush!(),
        typeof mp?.forceFlush === "function" ? mp.forceFlush() : undefined,
      ]);
    },
    async shutdown() {
      for (const inst of pipeline.instrumentations ?? []) {
        const disable = (inst as { disable?: unknown } | null)?.disable;
        if (typeof disable === "function") {
          try {
            disable.call(inst);
          } catch {}
        }
      }
      await Promise.all([
        provider.shutdown!(),
        typeof mp?.shutdown === "function" ? mp.shutdown() : undefined,
      ]);
    },
  };
}

export const registerOtel = registerOtelPipeline;
