import type { TelemetryOptions } from "ai";
import type { SessionTraceSeed } from "#context/keys.js";
import type { InstrumentationEvent } from "#instrumentation/lifecycle.js";
import { applyPrincipalTraceDecision } from "#instrumentation/principal-summary.js";
import type { ChannelAudience } from "#shared/channel-audience.js";
import type { ConversationContext } from "#context/conversation-context.js";
import { readGatewayRouting } from "#shared/gateway-routing.js";
import { parseNonNegativeUsd } from "#shared/provider-cost.js";
import {
  applyAudienceCeiling,
  applyLiveDeliveryAudienceCeiling,
  defaultContentCapture,
  isSampledTrace,
  readInstrumentationDecision,
  resolveTracePolicy,
  resolveTracePolicyDecision,
  type ForwardedTraceAssertion,
  type InstrumentationContentContext,
  type InstrumentationDecision,
  type TraceContentCeiling,
} from "#shared/trace-policy.js";
import type { OtelHarnessSettings } from "#instrumentation/tracing/eve/otel-declaration.js";

export const SAFE_MODEL_ERROR_TYPES: ReadonlySet<string> = new Set([
  "AI_APICallError",
  "AI_LoadAPIKeyError",
  "AI_RetryError",
  "ContentFilteredModelResponseError",
  "EmptyModelResponseError",
  "GatewayAuthenticationError",
  "GatewayInternalServerError",
  "GatewayInvalidRequestError",
  "GatewayModelNotFoundError",
  "GatewayRateLimitError",
  "GatewayTimeoutError",
  "ModelCredentialFailure",
  "ModelStreamStalledError",
]);

export interface InheritedContentCapture {
  readonly emit?: boolean;
  readonly recordInputs?: boolean;
  readonly recordOutputs?: boolean;
}

export interface ContentCaptureInput {
  readonly audience: ChannelAudience;
  readonly conversation: InstrumentationContentContext;
  readonly forwardedTracePolicy?: ForwardedTraceAssertion;
  readonly traceSeed?: {
    readonly decision?: InstrumentationDecision;
    readonly traceFlags: number;
  };
}

export function resolveDefaultContentCapture(
  session: ContentCaptureInput,
  inherited?: InheritedContentCapture,
): TraceContentCeiling {
  const inheritedAllows = (value: boolean | undefined) =>
    inherited?.emit !== false && value !== false;
  const base = defaultContentCapture(session.conversation, session.forwardedTracePolicy?.ceiling);
  let recordInputs = base.recordInputs && inheritedAllows(inherited?.recordInputs);
  let recordOutputs = base.recordOutputs && inheritedAllows(inherited?.recordOutputs);
  if (session.traceSeed !== undefined && (recordInputs || recordOutputs)) {
    const seedDecision =
      session.traceSeed.decision ??
      resolveTracePolicyDecision(isSampledTrace(session.traceSeed), session.conversation);
    const effectiveSeed = applyLiveDeliveryAudienceCeiling(
      seedDecision,
      session.audience,
      session.forwardedTracePolicy,
      session.conversation.environment,
    );
    if (effectiveSeed.action === "drop") {
      return { recordInputs: false, recordOutputs: false };
    }
    recordInputs = recordInputs && effectiveSeed.recordInputs;
    recordOutputs = recordOutputs && effectiveSeed.recordOutputs;
  }
  return { recordInputs, recordOutputs };
}

export function fallbackTelemetryForContentCapture(
  capture: TraceContentCeiling,
): TelemetryOptions | undefined {
  if (capture.recordInputs && capture.recordOutputs) return undefined;
  return {
    recordInputs: capture.recordInputs,
    recordOutputs: capture.recordOutputs,
  };
}

export function resolveInstrumentationTraceDecision(
  settings: OtelHarnessSettings | undefined,
  agentName: string,
  conversation: ConversationContext,
  traceSeed: SessionTraceSeed | undefined,
  persisted: InstrumentationDecision | undefined,
): InstrumentationDecision | undefined {
  if (settings === undefined) return undefined;
  if (traceSeed?.decision !== undefined) return readInstrumentationDecision(traceSeed.decision);
  if (persisted !== undefined) return persisted;
  if (traceSeed !== undefined) {
    return resolveTracePolicyDecision(isSampledTrace(traceSeed), conversation);
  }
  return resolveTracePolicy(settings.tracePolicy, { agentName, ...conversation });
}

export function instrumentationEventForTraceDecision(
  event: InstrumentationEvent,
  decision: InstrumentationDecision,
  content: InstrumentationContentContext,
  options: { readonly applyAudienceCeiling?: boolean } = {},
): InstrumentationEvent {
  const effective =
    options.applyAudienceCeiling === false ? decision : applyAudienceCeiling(decision, content);
  return effective.action === "drop"
    ? withoutInstrumentationContent(event)
    : withInstrumentationDecision(event, effective);
}

export function withoutInstrumentationContent(event: InstrumentationEvent): InstrumentationEvent {
  return withInstrumentationDecision(event, {
    action: "record",
    recordInputs: false,
    recordOutputs: false,
  });
}

export function withInstrumentationDecision(
  event: InstrumentationEvent,
  decision: Extract<InstrumentationDecision, { action: "record" }>,
): InstrumentationEvent {
  switch (event.type) {
    case "session.started":
      return decision.recordInputs ? event : Object.freeze({ ...event, title: undefined });
    case "call.requested":
      return decision.recordInputs
        ? event
        : Object.freeze({
            ...event,
            input: undefined,
            capability: Object.freeze({ ...event.capability, label: undefined }),
          });
    case "decision.started":
    case "delivery.consumed":
    case "model.call.started":
      return decision.recordInputs ? event : Object.freeze({ ...event, input: undefined });
    case "interaction.opened":
      return decision.recordOutputs ? event : Object.freeze({ ...event, request: undefined });
    case "interaction.settled":
      return Object.freeze({
        ...event,
        error: decision.recordOutputs ? event.error : undefined,
        answer: decision.recordInputs ? event.answer : undefined,
        responder: applyPrincipalTraceDecision(event.responder, decision),
      });
    case "decision.settled":
      return decision.recordOutputs || event.outcome === "failed"
        ? event
        : Object.freeze({ ...event, output: undefined });
    case "call.settled":
      return decision.recordOutputs
        ? event
        : Object.freeze({ ...event, error: undefined, output: undefined });
    case "model.call.settled":
      if (event.outcome === "failed") {
        if (decision.recordOutputs) return event;
        const type = event.error instanceof Error ? event.error.name : event.errorType;
        const errorType = type !== undefined && SAFE_MODEL_ERROR_TYPES.has(type) ? type : undefined;
        return Object.freeze({ ...event, error: undefined, errorType });
      }
      return decision.recordOutputs
        ? event
        : Object.freeze({
            ...event,
            content: undefined,
            providerMetadata:
              event.providerMetadata === undefined
                ? undefined
                : structuralProviderMetadata(event.providerMetadata),
          });
    case "memory.operation.settled":
      if (event.outcome === "failed")
        return decision.recordOutputs ? event : Object.freeze({ ...event, error: undefined });
      return decision.recordInputs ? event : Object.freeze({ ...event, outputRecords: undefined });
    case "model.retried":
    case "model.settled": {
      if (decision.recordOutputs) return event;
      const rawType = event.error instanceof Error ? event.error.name : undefined;
      const safeType =
        rawType !== undefined && SAFE_MODEL_ERROR_TYPES.has(rawType) ? rawType : undefined;
      return Object.freeze({
        ...event,
        error: undefined,
        ...(safeType !== undefined && { errorCode: safeType }),
      });
    }
    case "session.ended":
    case "turn.settled":
      return decision.recordOutputs ? event : Object.freeze({ ...event, error: undefined });
    default:
      return event;
  }
}

export function structuralProviderMetadata(
  metadata: Readonly<Record<string, unknown>>,
): Readonly<Record<string, unknown>> {
  const result: Record<string, unknown> = {};
  const gateway = metadata["gateway"];
  if (typeof gateway === "object" && gateway !== null && !Array.isArray(gateway)) {
    const source = gateway as Readonly<Record<string, unknown>>;
    const structural: Record<string, unknown> = {};
    for (const key of ["cost", "marketCost"] as const) {
      const parsed = parseNonNegativeUsd(source[key]);
      if (parsed !== undefined) structural[key] = source[key];
    }
    if (typeof source["generationId"] === "string" || typeof source["generationId"] === "number") {
      structural["generationId"] = source["generationId"];
    }
    const routing = readGatewayRouting(source["routing"]);
    if (routing !== undefined) structural["routing"] = routing;
    if (Object.keys(structural).length > 0) result["gateway"] = Object.freeze(structural);
  }
  const openrouter = metadata["openrouter"];
  if (typeof openrouter === "object" && openrouter !== null && !Array.isArray(openrouter)) {
    const usage = (openrouter as Readonly<Record<string, unknown>>)["usage"];
    if (typeof usage === "object" && usage !== null && !Array.isArray(usage)) {
      const cost = (usage as Readonly<Record<string, unknown>>)["cost"];
      if (parseNonNegativeUsd(cost) !== undefined) {
        result["openrouter"] = Object.freeze({ usage: Object.freeze({ cost }) });
      }
    }
  }
  return Object.freeze(result);
}
