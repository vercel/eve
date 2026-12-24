import { CHANNEL_AUDIENCES, type ChannelAudience } from "#shared/channel-audience.js";
import type {
  ConversationContext,
  ConversationEnvironment,
} from "#context/conversation-context.js";

export type InstrumentationDecision =
  | { readonly action: "drop" }
  | {
      readonly action: "record";
      readonly recordInputs: boolean;
      readonly recordOutputs: boolean;
      readonly explicitContentAudience?: ChannelAudience;
    };

export const DROP_INSTRUMENTATION: InstrumentationDecision = { action: "drop" };

export interface InstrumentationContentContext {
  readonly audience: ChannelAudience;
  readonly environment: ConversationEnvironment;
}

/**
 * What a {@link TraceCapturePolicy} receives: the agent name and the conversation's channel,
 * audience, environment, and principal type.
 */
export type TraceCaptureContext = { readonly agentName: string } & ConversationContext;

/** Whether to emit a trace and, when emitting, whether to record model inputs and outputs. */
export type TracePolicyDecision =
  | { readonly emit: false }
  | {
      readonly emit: true;
      readonly recordInputs: boolean;
      readonly recordOutputs: boolean;
    };

/**
 * Decides per conversation whether to emit traces and record content. `true` emits and records
 * content only for public audiences or in development; `false` drops the trace.
 */
export type TraceCapturePolicy = (trace: TraceCaptureContext) => TracePolicyDecision | boolean;

export interface TraceContentCeiling {
  readonly recordInputs: boolean;
  readonly recordOutputs: boolean;
}

export interface ForwardedTraceAssertion {
  readonly ceiling: TraceContentCeiling;
  readonly originAudience: ChannelAudience;
}

export const FAIL_CLOSED_FORWARDED_TRACE_ASSERTION: ForwardedTraceAssertion = {
  ceiling: { recordInputs: false, recordOutputs: false },
  originAudience: "unknown",
};

interface ResolvedForwardedTraceState {
  readonly decision?: InstrumentationDecision;
  readonly forwardedTracePolicy?: ForwardedTraceAssertion;
  readonly traceFlags: number;
}

interface ForwardedTraceSeedState {
  readonly decision?: unknown;
  readonly forwardedTracePolicy?: unknown;
  readonly traceFlags: number;
}

export function isSampledTrace(context: { readonly traceFlags: number }): boolean {
  return (context.traceFlags & 1) !== 0;
}

export function shouldCaptureInstrumentationContent(
  context: InstrumentationContentContext,
): boolean {
  return context.audience === "public" || context.environment === "development";
}

export function shouldSuppressGatewayTranscripts(
  decision: InstrumentationDecision | TraceContentCeiling,
): boolean {
  if ("action" in decision) {
    return decision.action === "drop" || !decision.recordInputs || !decision.recordOutputs;
  }
  return !decision.recordInputs || !decision.recordOutputs;
}

export function readInstrumentationDecision(value: unknown): InstrumentationDecision | undefined {
  if (value === undefined) return undefined;
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return DROP_INSTRUMENTATION;
  }
  const decision = value as Partial<InstrumentationDecision>;
  if (decision.action === "drop") return DROP_INSTRUMENTATION;
  return decision.action === "record" &&
    typeof decision.recordInputs === "boolean" &&
    typeof decision.recordOutputs === "boolean"
    ? {
        action: "record",
        recordInputs: decision.recordInputs,
        recordOutputs: decision.recordOutputs,
        ...(decision.explicitContentAudience !== undefined &&
        CHANNEL_AUDIENCES.includes(decision.explicitContentAudience)
          ? { explicitContentAudience: decision.explicitContentAudience }
          : undefined),
      }
    : DROP_INSTRUMENTATION;
}

export function intersectInstrumentationDecisions(
  left: InstrumentationDecision,
  right: InstrumentationDecision,
): InstrumentationDecision {
  if (left.action === "drop" || right.action === "drop") return DROP_INSTRUMENTATION;
  const explicitContentAudience =
    left.explicitContentAudience === undefined
      ? right.explicitContentAudience
      : right.explicitContentAudience === undefined ||
          left.explicitContentAudience === right.explicitContentAudience
        ? left.explicitContentAudience
        : undefined;
  return {
    action: "record",
    recordInputs: left.recordInputs && right.recordInputs,
    recordOutputs: left.recordOutputs && right.recordOutputs,
    ...(explicitContentAudience !== undefined ? { explicitContentAudience } : undefined),
  };
}

export function applyAudienceCeiling(
  decision: InstrumentationDecision,
  context: InstrumentationContentContext,
): InstrumentationDecision {
  if (
    decision.action === "drop" ||
    decision.explicitContentAudience === context.audience ||
    shouldCaptureInstrumentationContent(context)
  ) {
    return decision;
  }
  return { action: "record", recordInputs: false, recordOutputs: false };
}

export function resolveTracePolicy(
  policy: TraceCapturePolicy | undefined,
  trace: TraceCaptureContext,
  onError?: (error: unknown) => void,
): InstrumentationDecision {
  try {
    const decision = policy?.(trace);
    return resolveTracePolicyDecision(decision ?? true, trace);
  } catch (error) {
    try {
      onError?.(error);
    } catch {}
    return DROP_INSTRUMENTATION;
  }
}

export function resolveTracePolicyDecision(
  decision: TracePolicyDecision | boolean,
  context: {
    readonly audience: TraceCaptureContext["audience"];
    readonly environment: TraceCaptureContext["environment"];
  },
): InstrumentationDecision {
  if (decision === false) return DROP_INSTRUMENTATION;
  if (decision === true) {
    const content = shouldCaptureInstrumentationContent(context);
    return { action: "record", recordInputs: content, recordOutputs: content };
  }
  if (!decision.emit) return DROP_INSTRUMENTATION;
  return {
    action: "record",
    recordInputs: decision.recordInputs,
    recordOutputs: decision.recordOutputs,
    ...(decision.recordInputs || decision.recordOutputs
      ? { explicitContentAudience: context.audience }
      : undefined),
  };
}

export function decisionToTraceContentCeiling(value: unknown): TraceContentCeiling | undefined {
  const decision = readInstrumentationDecision(value);
  return decision?.action === "record"
    ? {
        recordInputs: decision.recordInputs,
        recordOutputs: decision.recordOutputs,
      }
    : undefined;
}

export function traceContentCeilingToDecision(
  ceiling: TraceContentCeiling,
): InstrumentationDecision {
  return { action: "record", ...ceiling };
}

export function formatTraceContentCeiling(ceiling: TraceContentCeiling): string {
  return `i${ceiling.recordInputs ? "1" : "0"}o${ceiling.recordOutputs ? "1" : "0"}`;
}

export function defaultContentCapture(
  context: InstrumentationContentContext,
  ceiling: TraceContentCeiling | undefined,
): TraceContentCeiling {
  const content = shouldCaptureInstrumentationContent(context);
  return {
    recordInputs: content && ceiling?.recordInputs !== false,
    recordOutputs: content && ceiling?.recordOutputs !== false,
  };
}

export function applyLiveDeliveryAudienceCeiling(
  decision: InstrumentationDecision,
  liveAudience: ChannelAudience,
  forwardedTracePolicy: ForwardedTraceAssertion | undefined,
  environment: InstrumentationContentContext["environment"],
): InstrumentationDecision {
  return forwardedTracePolicy !== undefined &&
    (liveAudience === "unknown" || liveAudience === forwardedTracePolicy.originAudience)
    ? decision
    : applyAudienceCeiling(decision, { audience: liveAudience, environment });
}

export function readForwardedTraceAssertion(value: unknown): ForwardedTraceAssertion | undefined {
  if (value === undefined) return undefined;
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return FAIL_CLOSED_FORWARDED_TRACE_ASSERTION;
  }
  const candidate = value as Partial<ForwardedTraceAssertion>;
  const ceiling = candidate.ceiling;
  if (
    ceiling === null ||
    typeof ceiling !== "object" ||
    typeof ceiling.recordInputs !== "boolean" ||
    typeof ceiling.recordOutputs !== "boolean"
  ) {
    return FAIL_CLOSED_FORWARDED_TRACE_ASSERTION;
  }
  if (
    candidate.originAudience !== "public" &&
    candidate.originAudience !== "private" &&
    candidate.originAudience !== "unknown"
  ) {
    return FAIL_CLOSED_FORWARDED_TRACE_ASSERTION;
  }
  return {
    ceiling: {
      recordInputs: ceiling.recordInputs,
      recordOutputs: ceiling.recordOutputs,
    },
    originAudience: candidate.originAudience,
  };
}

export function resolveForwardedTraceSeed(
  seed: ForwardedTraceSeedState | undefined,
  fallbackPolicy?: ForwardedTraceAssertion,
): ResolvedForwardedTraceState | undefined {
  if (seed === undefined) return undefined;
  const hasPolicy = Object.prototype.hasOwnProperty.call(seed, "forwardedTracePolicy");
  const forwardedTracePolicy = readForwardedTraceAssertion(
    hasPolicy ? seed.forwardedTracePolicy : fallbackPolicy,
  );
  let decision = readInstrumentationDecision(seed.decision);
  if (forwardedTracePolicy !== undefined) {
    const ceiling = traceContentCeilingToDecision(forwardedTracePolicy.ceiling);
    decision =
      decision === undefined
        ? DROP_INSTRUMENTATION
        : intersectInstrumentationDecisions(decision, ceiling);
  }
  return {
    decision,
    forwardedTracePolicy,
    traceFlags: decision?.action === "drop" ? seed.traceFlags & ~1 : seed.traceFlags,
  };
}

export interface TraceSeedLike {
  readonly decision?: unknown;
  readonly forwardedTracePolicy?: unknown;
  readonly traceFlags: number;
}

export interface TraceContentCaptureFlags {
  readonly emit?: boolean;
  readonly recordInputs?: boolean;
  readonly recordOutputs?: boolean;
}

export interface EffectiveTraceContentInput {
  readonly trace: TraceCaptureContext;
  readonly audience?: ChannelAudience;
  readonly traceSeed?: TraceSeedLike;
  readonly parentTraceContext?: TraceSeedLike;
  readonly eventTraceSeed?: TraceSeedLike;
  readonly persistedSessionDecision?: unknown;
  readonly forwardedTracePolicy?: ForwardedTraceAssertion;
  readonly callerCapture?: TraceContentCaptureFlags;
  readonly policy?: TraceCapturePolicy;
  readonly intersectPolicy?: boolean;
  readonly bindingCeiling?: TraceContentCeiling;
  readonly fallback?: "default" | "drop";
  readonly requireSampledParent?: boolean;
  readonly inheritScopeDecision?: boolean;
  readonly applyCallerCapture?: boolean;
  readonly applyLiveAudienceCeiling?: boolean;
}

export interface EffectiveTraceContent {
  readonly decision: InstrumentationDecision;
  readonly emit: boolean;
  readonly recordInputs: boolean;
  readonly recordOutputs: boolean;
  readonly ceiling: TraceContentCeiling;
  readonly capturesPrincipalIds: boolean;
  readonly suppressGatewayTranscripts: boolean;
}

export function resolveEffectiveTraceContent(
  input: EffectiveTraceContentInput,
  options: { readonly onPolicyError?: (error: unknown) => void } = {},
): EffectiveTraceContent {
  const content: InstrumentationContentContext = {
    audience: input.audience ?? input.trace.audience,
    environment: input.trace.environment,
  };
  const inherit = input.inheritScopeDecision !== false;
  const parent = input.parentTraceContext;

  if (input.requireSampledParent === true && parent !== undefined && !isSampledTrace(parent)) {
    return finalizeEffectiveTraceContent(DROP_INSTRUMENTATION, input, content);
  }

  const scopeState =
    input.traceSeed === undefined
      ? undefined
      : resolveForwardedTraceSeed(
          input.traceSeed,
          readForwardedTraceAssertion(parent?.forwardedTracePolicy),
        );
  const eventState =
    input.eventTraceSeed === undefined
      ? undefined
      : resolveForwardedTraceSeed(
          input.eventTraceSeed,
          input.forwardedTracePolicy ?? scopeState?.forwardedTracePolicy,
        );
  const effectiveForwardedPolicy =
    eventState?.forwardedTracePolicy ??
    scopeState?.forwardedTracePolicy ??
    input.forwardedTracePolicy ??
    readForwardedTraceAssertion(parent?.forwardedTracePolicy);

  let decision: InstrumentationDecision | undefined;
  if (inherit) {
    decision =
      eventState?.decision ??
      scopeState?.decision ??
      readInstrumentationDecision(input.persistedSessionDecision);
    if (decision === undefined) {
      const sampled = input.eventTraceSeed ?? input.traceSeed ?? parent;
      if (sampled !== undefined) {
        decision = resolveTracePolicyDecision(isSampledTrace(sampled), content);
      }
    }
  }

  if (input.policy !== undefined && (decision === undefined || input.intersectPolicy === true)) {
    const policyDecision = resolveTracePolicy(input.policy, input.trace, options.onPolicyError);
    decision =
      decision === undefined
        ? policyDecision
        : intersectInstrumentationDecisions(decision, policyDecision);
  }

  if (decision === undefined) {
    if (input.fallback === "drop") {
      return finalizeEffectiveTraceContent(DROP_INSTRUMENTATION, input, content);
    }
    decision = resolveTracePolicyDecision(true, content);
  }

  if (inherit && effectiveForwardedPolicy !== undefined) {
    decision = intersectInstrumentationDecisions(
      decision,
      traceContentCeilingToDecision(effectiveForwardedPolicy.ceiling),
    );
  }

  if (input.bindingCeiling !== undefined) {
    decision = intersectInstrumentationDecisions(
      decision,
      traceContentCeilingToDecision(input.bindingCeiling),
    );
  }

  if (input.applyLiveAudienceCeiling !== false) {
    decision = applyLiveDeliveryAudienceCeiling(
      decision,
      content.audience,
      effectiveForwardedPolicy,
      content.environment,
    );
  }

  return finalizeEffectiveTraceContent(decision, input, content);
}

function finalizeEffectiveTraceContent(
  decision: InstrumentationDecision,
  input: EffectiveTraceContentInput,
  content: InstrumentationContentContext,
): EffectiveTraceContent {
  const caller = input.callerCapture;
  const applyCaller = input.applyCallerCapture !== false;
  const emit = decision.action === "record" && (!applyCaller || caller?.emit !== false);
  const recordInputs =
    emit &&
    decision.action === "record" &&
    decision.recordInputs &&
    (!applyCaller || caller?.recordInputs !== false);
  const recordOutputs =
    emit &&
    decision.action === "record" &&
    decision.recordOutputs &&
    (!applyCaller || caller?.recordOutputs !== false);
  const ceiling: TraceContentCeiling = { recordInputs, recordOutputs };
  const explicitContentAudience =
    decision.action === "record" ? decision.explicitContentAudience : undefined;
  return {
    decision: emit
      ? {
          action: "record",
          recordInputs,
          recordOutputs,
          ...(explicitContentAudience !== undefined && { explicitContentAudience }),
        }
      : DROP_INSTRUMENTATION,
    emit,
    recordInputs,
    recordOutputs,
    ceiling,
    capturesPrincipalIds:
      recordInputs && recordOutputs && shouldCaptureInstrumentationContent(content),
    suppressGatewayTranscripts: shouldSuppressGatewayTranscripts(ceiling),
  };
}
