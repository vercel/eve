import type { InstrumentationEvent } from "#instrumentation/lifecycle.js";
import { applyPrincipalTraceDecision } from "#instrumentation/session-context.js";
import { readGatewayRouting } from "#shared/gateway-routing.js";
import {
  applyAudienceCeiling,
  type InstrumentationContentContext,
} from "#shared/instrumentation-content.js";
import type { InstrumentationDecision } from "#shared/instrumentation-decision.js";

export const withoutInstrumentationContent = (event: InstrumentationEvent): InstrumentationEvent =>
  withInstrumentationDecision(event, {
    action: "record",
    recordInputs: false,
    recordOutputs: false,
  });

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

export function withInstrumentationDecision(
  event: InstrumentationEvent,
  decision: Extract<InstrumentationDecision, { action: "record" }>,
): InstrumentationEvent {
  const { recordInputs: recIn, recordOutputs: recOut } = decision;
  switch (event.type) {
    case "session.started":
      return recIn ? event : Object.freeze({ ...event, title: undefined });
    case "call.requested":
      return recIn
        ? event
        : Object.freeze({
            ...event,
            input: undefined,
            capability: Object.freeze({ ...event.capability, label: undefined }),
          });
    case "delivery.consumed":
    case "model.call.started":
      return recIn ? event : Object.freeze({ ...event, input: undefined });
    case "interaction.opened":
      return recOut ? event : Object.freeze({ ...event, request: undefined });
    case "interaction.settled":
      return Object.freeze({
        ...event,
        error: recOut ? event.error : undefined,
        answer: recIn ? event.answer : undefined,
        responder: applyPrincipalTraceDecision(event.responder, decision),
      });
    case "call.settled":
      return recOut ? event : Object.freeze({ ...event, error: undefined, output: undefined });
    case "model.call.settled":
      if (event.outcome === "failed")
        return recOut ? event : Object.freeze({ ...event, error: undefined });
      return recOut
        ? event
        : Object.freeze({
            ...event,
            content: undefined,
            providerMetadata:
              event.providerMetadata && structuralProviderMetadata(event.providerMetadata),
          });
    case "memory.operation.settled":
      if (event.outcome === "failed")
        return recOut ? event : Object.freeze({ ...event, error: undefined });
      return recIn ? event : Object.freeze({ ...event, outputRecords: undefined });
    case "model.retried":
    case "model.settled":
    case "session.ended":
    case "turn.settled":
      return recOut ? event : Object.freeze({ ...event, error: undefined });
    default:
      return event;
  }
}

export function structuralProviderMetadata(
  metadata: Readonly<Record<string, unknown>>,
): Readonly<Record<string, unknown>> {
  const gateway = metadata["gateway"];
  if (typeof gateway !== "object" || gateway === null || Array.isArray(gateway))
    return Object.freeze({});
  const source = gateway as Readonly<Record<string, unknown>>;
  const out: Record<string, unknown> = {};
  for (const key of ["cost", "generationId", "marketCost"] as const) {
    const v = source[key];
    if (typeof v === "string" || typeof v === "number") out[key] = v;
  }
  const routing = readGatewayRouting(source["routing"]);
  if (routing !== undefined) out["routing"] = routing;
  return Object.freeze(Object.keys(out).length === 0 ? {} : { gateway: Object.freeze(out) });
}
