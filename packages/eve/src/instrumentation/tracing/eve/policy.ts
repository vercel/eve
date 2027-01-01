import type { ContextReader } from "#context/key.js";
import { SessionTraceSeedKey } from "#context/keys.js";
import { withoutInstrumentationContent } from "#instrumentation/content-policy.js";
import { instrumentationEventForTraceDecision } from "#instrumentation/content-policy.js";
import type { InstrumentationEvent, InstrumentationScope } from "#instrumentation/lifecycle.js";
import {
  bindTraceStateStore,
  type AgentTraceStateStore,
} from "#instrumentation/tracing/eve/agent-trace-state.js";
import { isSampledTrace, resolveTracePolicyDecision } from "#shared/trace-policy.js";
import {
  applyLiveDeliveryAudienceCeiling,
  resolveForwardedTraceSeed,
} from "#shared/trace-policy.js";
import { readInstrumentationDecision } from "#shared/trace-policy.js";
import { normalizeChannelAudience, type ChannelAudience } from "#shared/channel-audience.js";
import type { ConversationEnvironment } from "#context/conversation-context.js";
import { ConversationContextKey } from "#context/conversation-context.js";

export function createEveCapturePolicy(input: {
  readonly stateStore: AgentTraceStateStore;
  readonly environment: ConversationEnvironment;
  readonly recordInputs: boolean;
  readonly recordOutputs: boolean;
}) {
  return {
    async projectEvent(
      event: InstrumentationEvent,
      ctx?: ContextReader,
    ): Promise<InstrumentationEvent> {
      const store = bindTraceStateStore(input.stateStore, ctx);
      const sessionId = "scope" in event ? event.scope.sessionId : event.sessionId;
      const session = sessionId === undefined ? undefined : await store.get("session", sessionId);
      const audience = audienceForEvent(event, session?.channelAudience);
      const eventSeed = "traceSeed" in event ? event.traceSeed : undefined;
      const contextSeed = ctx?.get(SessionTraceSeedKey);
      const contextTraceState = resolveForwardedTraceSeed(contextSeed);
      const eventTraceState = resolveForwardedTraceSeed(
        eventSeed,
        contextTraceState?.forwardedTracePolicy,
      );
      const decisionForTrace = (trace: { readonly traceFlags: number } | undefined) =>
        trace === undefined
          ? undefined
          : resolveTracePolicyDecision(isSampledTrace(trace), {
              audience,
              environment: input.environment,
            });
      const decision =
        eventTraceState?.decision ??
        contextTraceState?.decision ??
        readInstrumentationDecision(session?.decision) ??
        decisionForTrace(eventSeed) ??
        decisionForTrace(contextSeed) ??
        decisionForTrace(session?.context);
      if (decision === undefined) return withoutInstrumentationContent(event);
      const normalizedEvent =
        eventTraceState === undefined || !("traceSeed" in event) || event.traceSeed === undefined
          ? event
          : {
              ...event,
              traceSeed: {
                ...event.traceSeed,
                decision: eventTraceState.decision,
                traceFlags: eventTraceState.traceFlags,
              },
            };
      return instrumentationEventForTraceDecision(
        normalizedEvent,
        applyLiveDeliveryAudienceCeiling(
          decision.action === "drop"
            ? decision
            : {
                ...decision,
                recordInputs: input.recordInputs && decision.recordInputs,
                recordOutputs: input.recordOutputs && decision.recordOutputs,
              },
          audience,
          eventTraceState?.forwardedTracePolicy ?? contextTraceState?.forwardedTracePolicy,
          input.environment,
        ),
        { audience, environment: input.environment },
        { applyAudienceCeiling: false },
      );
    },
    async forOperation(
      scope: Pick<InstrumentationScope, "sessionId" | "channelAudience">,
      context?: ContextReader,
    ) {
      const session = await bindTraceStateStore(input.stateStore, context).get(
        "session",
        scope.sessionId,
      );
      const seed = resolveForwardedTraceSeed(context?.get(SessionTraceSeedKey));
      const decision = seed?.decision ?? session?.decision;
      const effective =
        decision === undefined
          ? undefined
          : applyLiveDeliveryAudienceCeiling(
              decision,
              normalizeChannelAudience(
                scope.channelAudience ??
                  context?.get(ConversationContextKey)?.audience ??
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
