import type { SpanProcessor } from "#compiled/@vercel/otel/index.js";
import {
  withoutDeclinedContent,
  type ResolvedContentOptions,
} from "#compiled/@vercel/agent-runs/otel.js";
import { normalizeChannelAudience, type ChannelAudience } from "#shared/channel-audience.js";
import { channelAudienceFromContext } from "#tracing/eve/channel-audience-context.js";
import {
  normalizeSpanExportPolicies,
  type SpanExportContext,
  type SpanExportDecision,
  type SpanExportPolicy,
} from "#tracing/eve/span-export-policy.js";
import { hasConversationRelease, type LocalTracesProcessor } from "#tracing/local/traces.js";

/** @internal */
export function contentFilteringProcessor(
  downstream: SpanProcessor,
  exportPolicy?: SpanExportPolicy | readonly SpanExportPolicy[],
): SpanProcessor {
  return normalizeSpanExportPolicies(exportPolicy)
    .toReversed()
    .reduce((proc, policy) => policyFilteringProcessor(proc, policy), downstream);
}

interface SpanFacade {
  readonly exported: boolean;
  readonly refresh: () => void;
  readonly value: object;
}

const DROP = { exported: false, redactInputs: false, redactOutputs: false } as const;

function spanExportDecision(ctx: SpanExportContext, policy: SpanExportPolicy) {
  let decision: SpanExportDecision;
  try {
    decision = policy.span?.(ctx) ?? { emit: true };
  } catch {
    return DROP;
  }
  if (typeof decision !== "object" || decision === null) return DROP;
  if ("emit" in decision)
    return "redact" in decision
      ? DROP
      : { exported: decision.emit === true, redactInputs: false, redactOutputs: false };
  if (decision.redact !== true) return DROP;
  const redactInputs = decision.inputs === true;
  const redactOutputs = decision.outputs === true;
  return !redactInputs && !redactOutputs ? DROP : { exported: true, redactInputs, redactOutputs };
}

function spanExportContext(
  span: object,
  inheritedAudience: ChannelAudience = "unknown",
): SpanExportContext {
  const s = span as {
    readonly attributes?: unknown;
    readonly name?: unknown;
    readonly spanContext?: () => unknown;
  };
  const attrs =
    typeof s.attributes === "object" && s.attributes !== null
      ? (s.attributes as Readonly<Record<string, unknown>>)
      : {};
  const candidates = [
    attrs["agent.channel.audience"],
    attrs["ai.settings.context.eve.channel.audience"],
  ]
    .filter((v) => v !== undefined)
    .map(normalizeChannelAudience);
  const audience =
    candidates.length === 0
      ? inheritedAudience
      : candidates.every((v) => v === candidates[0])
        ? candidates[0]!
        : "unknown";
  const sc = s.spanContext?.();
  const ids =
    typeof sc === "object" && sc !== null ? (sc as Readonly<Record<string, unknown>>) : {};
  return {
    attributes: attrs,
    audience,
    name: typeof s.name === "string" ? s.name : "",
    spanId: typeof ids["spanId"] === "string" ? ids["spanId"] : "",
    traceId: typeof ids["traceId"] === "string" ? ids["traceId"] : "",
  };
}

function policyFilteringProcessor(
  downstream: SpanProcessor,
  policy: SpanExportPolicy,
): SpanProcessor {
  const facades = new WeakMap<object, SpanFacade>();
  const dropped = new WeakSet<object>();

  function facadeFor(span: object, inheritedAudience?: ChannelAudience): SpanFacade {
    const existing = facades.get(span);
    if (existing !== undefined) return existing;

    const ctx = spanExportContext(span, inheritedAudience);
    const decision = spanExportDecision(ctx, policy);
    const content: ResolvedContentOptions = {
      recordInputs: !decision.redactInputs,
      recordOutputs: !decision.redactOutputs,
    };
    const attributes: Record<string, unknown> = {};
    const events: unknown[] = [];
    const status: Record<string, unknown> = {};

    const refresh = (): void => {
      for (const k of Object.keys(attributes)) delete attributes[k];
      const srcAttrs = (span as { readonly attributes?: unknown }).attributes;
      if (typeof srcAttrs === "object" && srcAttrs !== null) {
        const visible =
          withoutDeclinedContent(srcAttrs as Record<string, unknown>, content) ??
          (srcAttrs as Record<string, unknown>);
        for (const [key, val] of Object.entries(visible)) {
          let attrDec: ReturnType<NonNullable<SpanExportPolicy["attribute"]>> = { emit: true };
          if (policy.attribute !== undefined) {
            try {
              attrDec = policy.attribute({ key, span: ctx, value: val });
            } catch {
              attrDec = { emit: false };
            }
          }
          if (typeof attrDec !== "object" || attrDec === null) continue;
          if ("emit" in attrDec && "replace" in attrDec) continue;
          if ("replace" in attrDec && attrDec.replace === true) {
            if (attrDec.value !== undefined) attributes[key] = attrDec.value;
          } else if ("emit" in attrDec && attrDec.emit === true) {
            attributes[key] = val;
          }
        }
      }
      events.length = 0;
      const srcEvents = (span as { readonly events?: unknown }).events;
      if (Array.isArray(srcEvents)) {
        if (content.recordOutputs) events.push(...srcEvents);
        else
          for (const ev of srcEvents)
            if (
              typeof ev === "object" &&
              ev !== null &&
              (ev as Record<string, unknown>)["name"] !== "exception"
            )
              events.push({ ...(ev as Record<string, unknown>), attributes: undefined });
      }
      for (const k of Object.keys(status)) delete status[k];
      const srcStatus = (span as { readonly status?: unknown }).status;
      if (typeof srcStatus === "object" && srcStatus !== null) {
        const st = srcStatus as Readonly<Record<string, unknown>>;
        if (st["code"] !== undefined) status["code"] = st["code"];
        if (content.recordOutputs && st["message"] !== undefined) status["message"] = st["message"];
      }
    };

    const target = Object.create(Reflect.getPrototypeOf(span)) as Record<PropertyKey, unknown>;
    const bound = new Map<PropertyKey, unknown>();
    let value: object;
    const readOriginal = (prop: PropertyKey): unknown => {
      const orig = Reflect.get(span, prop, span) as unknown;
      if (typeof orig !== "function" || prop === "constructor") return orig;
      let fn = bound.get(prop);
      if (fn === undefined) {
        fn = (...args: unknown[]) => {
          const res = Reflect.apply(orig, span, args) as unknown;
          refresh();
          return res === span ? value : res;
        };
        bound.set(prop, fn);
      }
      return fn;
    };

    for (const [k, v] of [
      ["attributes", attributes],
      ["events", events],
      ["status", status],
    ] as const)
      Object.defineProperty(target, k, { configurable: true, enumerable: true, value: v });
    for (const prop of Reflect.ownKeys(span)) {
      if (prop === "attributes" || prop === "events" || prop === "status") continue;
      const desc = Reflect.getOwnPropertyDescriptor(span, prop);
      Object.defineProperty(target, prop, {
        configurable: true,
        enumerable: desc?.enumerable ?? false,
        get: () => readOriginal(prop),
      });
    }

    value = new Proxy(target, {
      get: (t, p, r) => (Object.hasOwn(t, p) ? Reflect.get(t, p, r) : readOriginal(p)),
    });
    const facade: SpanFacade = { exported: decision.exported, refresh, value };
    refresh();
    facades.set(span, facade);
    return facade;
  }

  const filtering: SpanProcessor = {
    forceFlush: () => downstream.forceFlush(),
    shutdown: () => downstream.shutdown(),
    onStart(span, parentContext) {
      if (typeof span !== "object" || span === null) return;
      const scoped = facadeFor(span, channelAudienceFromContext(parentContext));
      if (!scoped.exported) {
        dropped.add(span);
        return;
      }
      downstream.onStart(scoped.value, parentContext);
    },
    onEnd(span) {
      if (typeof span !== "object" || span === null) return;
      const scoped = facadeFor(span);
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
  };

  if (!hasConversationRelease(downstream)) return filtering;
  const releasing: LocalTracesProcessor = {
    ...filtering,
    releaseConversation: (id) => downstream.releaseConversation(id),
  };
  return releasing;
}
