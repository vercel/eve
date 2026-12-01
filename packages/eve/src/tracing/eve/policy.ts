import { contextStorage } from "#context/container.js";
import { SessionTraceSeedKey } from "#context/keys.js";
import {
  instrumentationEventForTraceDecision,
  withoutInstrumentationContent,
} from "#instrumentation/content.js";
import type { InstrumentationEvent, InstrumentationScope } from "#instrumentation/lifecycle.js";
import { normalizeChannelAudience, type ChannelAudience } from "#shared/channel-audience.js";
import {
  ConversationContextKey,
  type ConversationEnvironment,
} from "#shared/conversation-context.js";
import {
  applyLiveDeliveryAudienceCeiling,
  resolveForwardedTraceSeed,
} from "#shared/forwarded-trace-policy.js";
import { readInstrumentationDecision } from "#shared/instrumentation-decision.js";
import { isSampledTrace, resolveTracePolicyDecision } from "#shared/trace-policy.js";
import type { AgentTraceStateStore } from "#tracing/eve/agent-trace-state.js";

function audienceForEvent(
  event: InstrumentationEvent,
  sessionAudience: ChannelAudience | undefined,
): ChannelAudience {
  if ("delivery" in event) return normalizeChannelAudience(event.delivery?.channelAudience);
  if ("scope" in event && event.scope.channelAudience !== undefined)
    return normalizeChannelAudience(event.scope.channelAudience);
  if (event.type === "session.started") return normalizeChannelAudience(event.channelAudience);
  return normalizeChannelAudience(sessionAudience);
}

export function createEveCapturePolicy(input: {
  readonly stateStore: AgentTraceStateStore;
  readonly environment: ConversationEnvironment;
  readonly recordInputs: boolean;
  readonly recordOutputs: boolean;
}) {
  return {
    async projectEvent(event: InstrumentationEvent): Promise<InstrumentationEvent> {
      const session = await input.stateStore.get(
        "session",
        "scope" in event ? event.scope.sessionId : event.sessionId,
      );
      const audience = audienceForEvent(event, session?.channelAudience);
      const eventSeed = "traceSeed" in event ? event.traceSeed : undefined;
      const contextSeed = contextStorage.getStore()?.get(SessionTraceSeedKey);
      const ctxState = resolveForwardedTraceSeed(contextSeed);
      const evState = resolveForwardedTraceSeed(eventSeed, ctxState?.forwardedTracePolicy);
      const fromTrace = (t: { readonly traceFlags: number } | undefined) =>
        t &&
        resolveTracePolicyDecision(isSampledTrace(t), { audience, environment: input.environment });
      const decision =
        evState?.decision ??
        ctxState?.decision ??
        readInstrumentationDecision(session?.decision) ??
        fromTrace(eventSeed) ??
        fromTrace(contextSeed) ??
        fromTrace(session?.context);
      if (decision === undefined) return withoutInstrumentationContent(event);
      const normalized =
        evState === undefined || !("traceSeed" in event) || event.traceSeed === undefined
          ? event
          : {
              ...event,
              traceSeed: {
                ...event.traceSeed,
                decision: evState.decision,
                traceFlags: evState.traceFlags,
              },
            };
      return instrumentationEventForTraceDecision(
        normalized,
        applyLiveDeliveryAudienceCeiling(
          decision.action === "drop"
            ? decision
            : {
                ...decision,
                recordInputs: input.recordInputs && decision.recordInputs,
                recordOutputs: input.recordOutputs && decision.recordOutputs,
              },
          audience,
          evState?.forwardedTracePolicy ?? ctxState?.forwardedTracePolicy,
          input.environment,
        ),
        { audience, environment: input.environment },
        { applyAudienceCeiling: false },
      );
    },
    async forOperation(scope: Pick<InstrumentationScope, "sessionId" | "channelAudience">) {
      const session = await input.stateStore.get("session", scope.sessionId);
      const ctx = contextStorage.getStore();
      const seed = resolveForwardedTraceSeed(ctx?.get(SessionTraceSeedKey));
      const decision = seed?.decision ?? session?.decision;
      const effective =
        decision &&
        applyLiveDeliveryAudienceCeiling(
          decision,
          normalizeChannelAudience(
            scope.channelAudience ??
              ctx?.get(ConversationContextKey)?.audience ??
              session?.channelAudience,
          ),
          seed?.forwardedTracePolicy,
          input.environment,
        );
      return {
        recordInputs:
          input.recordInputs && effective?.action === "record" && effective.recordInputs,
        recordOutputs:
          input.recordOutputs && effective?.action === "record" && effective.recordOutputs,
      };
    },
  };
}
