import type { SpanProcessor } from "#instrumentation/tracing/eve/otel-configuration.js";

import { withoutDeclinedContent, type ResolvedContentOptions } from "@vercel/agent-runs/otel";
import {
  hasConversationRelease,
  type LocalTracesProcessor,
} from "#instrumentation/tracing/local/traces.js";
import { normalizeChannelAudience } from "#shared/channel-audience.js";
import type { ChannelAudience } from "#shared/channel-audience.js";
import {
  normalizeSpanExportPolicies,
  type SpanExportContext,
  type SpanExportDecision,
  type SpanExportPolicy,
} from "#instrumentation/tracing/eve/span-export-policy.js";
import { createLogger } from "#context/logging.js";
import { readActiveSession } from "#context/turn-principals.js";
import { channelAudienceFromContext } from "#instrumentation/tracing/eve/channel-audience-context.js";
import type {
  SpanAttributeRedactor,
  SpanAttributeValue,
} from "#instrumentation/tracing/eve/otel-configuration.js";

const log = createLogger("tracing.redaction");

let registeredSpanAttributeRedactor: SpanAttributeRedactor | undefined;
const inPlaceRedactedSpans = new WeakSet<object>();
const redactionPolicies = new WeakSet<SpanExportPolicy>();

export function markSpanInPlaceRedacted(span: object): void {
  inPlaceRedactedSpans.add(span);
  const attrs = (span as { readonly attributes?: unknown }).attributes;
  if (typeof attrs === "object" && attrs !== null) inPlaceRedactedSpans.add(attrs);
}

export function setActiveSpanAttributeRedactor(redact: SpanAttributeRedactor | undefined): void {
  registeredSpanAttributeRedactor = redact;
}

export function activeSpanAttributeRedactor(): SpanAttributeRedactor | undefined {
  return registeredSpanAttributeRedactor;
}

export interface ContentFilteringOptions {
  readonly redactSpanAttributes?: SpanAttributeRedactor;
}

export function applySpanAttributeRedactor(
  redact: SpanAttributeRedactor,
  key: string,
  value: unknown,
  spanName: string,
): SpanAttributeValue | undefined {
  try {
    const next = redact(key, value as SpanAttributeValue, { spanName });
    return next === undefined || next === null ? undefined : next;
  } catch (error) {
    log.warn("Span attribute redactor threw; dropping attribute.", {
      attributeKey: key,
      errorName: error instanceof Error ? error.name : typeof error,
      spanName,
    });
    return undefined;
  }
}

function redactionPolicy(redact: SpanAttributeRedactor): SpanExportPolicy {
  const policy: SpanExportPolicy = {
    attribute: ({ key, span, value }) => {
      const redacted = applySpanAttributeRedactor(redact, key, value, span.name);
      if (redacted === undefined) return { emit: false };
      return { replace: true, value: redacted };
    },
  };
  redactionPolicies.add(policy);
  return policy;
}

const contentFilteringMeta = new WeakMap<
  SpanProcessor,
  { readonly downstream: SpanProcessor; readonly policies: readonly SpanExportPolicy[] }
>();

/** @internal */
export function contentFilteringProcessor(
  downstream: SpanProcessor,
  exportPolicy?: SpanExportPolicy | readonly SpanExportPolicy[],
  options?: ContentFilteringOptions,
): SpanProcessor {
  const basePolicies = normalizeSpanExportPolicies(exportPolicy);
  const policies =
    options?.redactSpanAttributes === undefined
      ? basePolicies
      : [...basePolicies, redactionPolicy(options.redactSpanAttributes)];
  if (policies.length === 0) return downstream;

  let processor = downstream;
  for (const policy of policies.toReversed()) {
    processor = policyFilteringProcessor(processor, policy);
  }
  contentFilteringMeta.set(processor, { downstream, policies });
  return processor;
}

/** @internal */
export function withSpanAttributeRedactor(
  processor: SpanProcessor,
  redactSpanAttributes: SpanAttributeRedactor,
): SpanProcessor {
  const existing = contentFilteringMeta.get(processor);
  if (existing !== undefined) {
    return contentFilteringProcessor(existing.downstream, existing.policies, {
      redactSpanAttributes,
    });
  }
  return contentFilteringProcessor(processor, undefined, { redactSpanAttributes });
}

function policyFilteringProcessor(
  downstream: SpanProcessor,
  exportPolicy: SpanExportPolicy,
): SpanProcessor {
  const facades = new WeakMap<object, SpanFacade>();
  const dropped = new WeakSet<object>();
  const filtering: SpanProcessor = {
    forceFlush: () => downstream.forceFlush(),
    onEnd: (span) => {
      if (typeof span !== "object" || span === null) {
        return;
      }
      if (redactionPolicies.has(exportPolicy)) {
        const attrs = (span as { readonly attributes?: unknown }).attributes;
        if (
          inPlaceRedactedSpans.has(span) ||
          (typeof attrs === "object" && attrs !== null && inPlaceRedactedSpans.has(attrs))
        ) {
          downstream.onEnd(span);
          return;
        }
      }

      const scoped = facadeFor(span, exportPolicy, facades);
      if (dropped.has(span) || !scoped.exported) {
        dropped.delete(span);
        facades.delete(span);
        return;
      }
      scoped.refresh();
      try {
        downstream.onEnd(scoped.value);
      } finally {
        facades.delete(span);
      }
    },
    onStart: (span, parentContext) => {
      if (typeof span !== "object" || span === null) {
        return;
      }
      const scoped = facadeFor(
        span,
        exportPolicy,
        facades,
        channelAudienceFromContext(parentContext),
      );
      if (!scoped.exported) {
        dropped.add(span);
        return;
      }
      scoped.refresh();
      downstream.onStart(scoped.value, parentContext);
    },
    shutdown: () => downstream.shutdown(),
  };

  if (!hasConversationRelease(downstream)) return filtering;
  const releasing: LocalTracesProcessor = {
    ...filtering,
    releaseConversation: (conversationId) => downstream.releaseConversation(conversationId),
  };
  return releasing;
}

interface SpanFacade {
  readonly context: SpanExportContext;
  readonly exported: boolean;
  readonly refresh: () => void;
  readonly value: object;
}

function facadeFor(
  span: object,
  exportPolicy: SpanExportPolicy,
  facades: WeakMap<object, SpanFacade>,
  inheritedAudience?: ChannelAudience,
): SpanFacade {
  const existing = facades.get(span);
  if (existing !== undefined) return existing;

  const context = spanExportContext(span, inheritedAudience);
  const decision = spanExportDecision(context, exportPolicy);
  const effectiveContent = {
    recordInputs: !decision.redactInputs,
    recordOutputs: !decision.redactOutputs,
  };
  const attributes: Record<string, unknown> = {};
  const events: unknown[] = [];
  const status: Record<string, unknown> = {};
  const target = Object.create(Reflect.getPrototypeOf(span)) as Record<PropertyKey, unknown>;
  const boundMethods = new Map<PropertyKey, unknown>();
  const refresh = (): void => {
    refreshAttributes(attributes, span, effectiveContent, context, exportPolicy);
    refreshEvents(events, span, effectiveContent);
    refreshStatus(status, span, effectiveContent);
  };
  let value: object;
  const readOriginal = (property: PropertyKey): unknown => {
    const original = Reflect.get(span, property, span) as unknown;
    if (typeof original !== "function" || property === "constructor") return original;

    const bound = boundMethods.get(property);
    if (bound !== undefined) return bound;
    const created = (...args: unknown[]) => {
      const result = Reflect.apply(original, span, args) as unknown;
      refresh();
      return result === span ? value : result;
    };
    boundMethods.set(property, created);
    return created;
  };

  Object.defineProperty(target, "attributes", {
    configurable: true,
    enumerable: true,
    value: attributes,
  });
  Object.defineProperty(target, "events", {
    configurable: true,
    enumerable: true,
    value: events,
  });
  Object.defineProperty(target, "status", {
    configurable: true,
    enumerable: true,
    value: status,
  });
  for (const property of Reflect.ownKeys(span)) {
    if (property === "attributes" || property === "events" || property === "status") continue;
    const descriptor = Reflect.getOwnPropertyDescriptor(span, property);
    Object.defineProperty(target, property, {
      configurable: true,
      enumerable: descriptor?.enumerable ?? false,
      get: () => readOriginal(property),
    });
  }

  value = new Proxy(target, {
    get: (facadeTarget, property, receiver) =>
      Object.hasOwn(facadeTarget, property)
        ? Reflect.get(facadeTarget, property, receiver)
        : readOriginal(property),
  });
  const facade = {
    context,
    exported: decision.exported,
    refresh,
    value,
  };
  facades.set(span, facade);
  return facade;
}

function refreshAttributes(
  destination: Record<string, unknown>,
  span: object,
  content: ResolvedContentOptions,
  context: SpanExportContext,
  policy: SpanExportPolicy | undefined,
): void {
  for (const key of Object.keys(destination)) delete destination[key];

  const source = (span as { readonly attributes?: unknown }).attributes;
  if (typeof source !== "object" || source === null) return;

  const rawName = (span as { readonly name?: unknown }).name;
  const effectiveContext =
    typeof rawName === "string" && rawName !== context.name
      ? { ...context, name: rawName }
      : context;
  const kept = withoutDeclinedContent(source as Record<string, unknown>, content);
  const visible = kept ?? (source as Record<string, unknown>);
  for (const [key, value] of Object.entries(visible)) {
    const decision = attributeDecision(policy, { key, span: effectiveContext, value });
    if (typeof decision !== "object" || decision === null) continue;
    if ("emit" in decision && "replace" in decision) continue;
    if ("replace" in decision && decision.replace === true) {
      if (decision.value !== undefined) destination[key] = decision.value;
    } else if ("emit" in decision && decision.emit === true) {
      destination[key] = value;
    }
  }
}

function spanExportContext(
  span: object,
  inheritedAudience: ChannelAudience = "unknown",
): SpanExportContext {
  const attributes = (span as { readonly attributes?: unknown }).attributes;
  const record =
    typeof attributes === "object" && attributes !== null
      ? (attributes as Readonly<Record<string, unknown>>)
      : {};
  const candidates = [
    record["agent.channel.audience"],
    record["ai.settings.context.eve.channel.audience"],
  ].filter((value) => value !== undefined);
  const normalized = candidates.map(normalizeChannelAudience);
  const audience =
    normalized.length > 0 && normalized.every((value) => value === normalized[0])
      ? normalized[0]!
      : normalized.length > 0
        ? "unknown"
        : inheritedAudience;
  const spanContext = (span as { readonly spanContext?: () => unknown }).spanContext?.();
  const ids =
    typeof spanContext === "object" && spanContext !== null
      ? (spanContext as Readonly<Record<string, unknown>>)
      : {};
  const name = (span as { readonly name?: unknown }).name;
  const session = readActiveSession();
  return {
    attributes: record,
    audience,
    name: typeof name === "string" ? name : "",
    ...(session !== undefined && { session }),
    spanId: typeof ids["spanId"] === "string" ? ids["spanId"] : "",
    traceId: typeof ids["traceId"] === "string" ? ids["traceId"] : "",
  };
}

function spanExportDecision(
  context: SpanExportContext,
  policy: SpanExportPolicy,
): {
  readonly exported: boolean;
  readonly redactInputs: boolean;
  readonly redactOutputs: boolean;
} {
  let decision: SpanExportDecision;
  try {
    decision = policy.span?.(context) ?? { emit: true };
  } catch {
    return { exported: false, redactInputs: false, redactOutputs: false };
  }
  if (typeof decision !== "object" || decision === null) {
    return { exported: false, redactInputs: false, redactOutputs: false };
  }
  if ("emit" in decision) {
    if ("redact" in decision) {
      return { exported: false, redactInputs: false, redactOutputs: false };
    }
    return {
      exported: typeof decision.emit === "boolean" && decision.emit,
      redactInputs: false,
      redactOutputs: false,
    };
  }
  if (decision.redact !== true) {
    return { exported: false, redactInputs: false, redactOutputs: false };
  }
  const redactInputs = decision.inputs === true;
  const redactOutputs = decision.outputs === true;
  if (!redactInputs && !redactOutputs) {
    return { exported: false, redactInputs: false, redactOutputs: false };
  }
  return {
    exported: true,
    redactInputs,
    redactOutputs,
  };
}

function attributeDecision(
  policy: SpanExportPolicy | undefined,
  input: Parameters<NonNullable<SpanExportPolicy["attribute"]>>[0],
) {
  if (policy?.attribute === undefined) return { emit: true } as const;
  try {
    return policy.attribute(input);
  } catch {
    return { emit: false } as const;
  }
}

function refreshEvents(
  destination: unknown[],
  span: object,
  content: ResolvedContentOptions,
): void {
  destination.length = 0;
  const source = (span as { readonly events?: unknown }).events;
  if (!Array.isArray(source)) return;
  if (content.recordOutputs) {
    destination.push(...source);
    return;
  }
  for (const event of source) {
    if (typeof event !== "object" || event === null) continue;
    const record = event as Readonly<Record<string, unknown>>;
    if (record["name"] === "exception") continue;
    destination.push({ ...record, attributes: undefined });
  }
}

function refreshStatus(
  destination: Record<string, unknown>,
  span: object,
  content: ResolvedContentOptions,
): void {
  for (const key of Object.keys(destination)) delete destination[key];
  const source = (span as { readonly status?: unknown }).status;
  if (typeof source !== "object" || source === null) return;
  const record = source as Readonly<Record<string, unknown>>;
  if (record["code"] !== undefined) destination["code"] = record["code"];
  if (content.recordOutputs && record["message"] !== undefined) {
    destination["message"] = record["message"];
  }
}
