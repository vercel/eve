import {
  ConversationContextKey,
  type ConversationEnvironment,
} from "#context/conversation-context.js";
import type { ContextReader } from "#context/key.js";
import { SessionTraceSeedKey } from "#context/keys.js";
import {
  instrumentationEventForTraceDecision,
  withoutInstrumentationContent,
} from "#instrumentation/content-policy.js";
import type { InstrumentationEvent, InstrumentationScope } from "#instrumentation/lifecycle.js";
import type { InstrumentationScopeSnapshot } from "#instrumentation/scope-snapshot.js";
import {
  bindTraceStateStore,
  type AgentTraceStateStore,
} from "#instrumentation/tracing/eve/agent-trace-state.js";
import { normalizeChannelAudience, type ChannelAudience } from "#shared/channel-audience.js";
import {
  readForwardedTraceAssertion,
  resolveEffectiveTraceContent,
  resolveForwardedTraceSeed,
} from "#shared/trace-policy.js";

export function createEveCapturePolicy(input: {
  readonly stateStore: AgentTraceStateStore;
  readonly environment: ConversationEnvironment;
  readonly recordInputs: boolean;
  readonly recordOutputs: boolean;
}) {
  return {
    async projectEvent(
      event: InstrumentationEvent,
      snapshot?: InstrumentationScopeSnapshot,
    ): Promise<InstrumentationEvent> {
      const targetContext = snapshot?.stateContext ?? snapshot?.context;
      const store = bindTraceStateStore(input.stateStore, targetContext);
      const sessionId = "scope" in event ? event.scope.sessionId : event.sessionId;
      const session = sessionId === undefined ? undefined : await store.get("session", sessionId);
      const audience = audienceForEvent(
        event,
        session?.channelAudience ?? snapshot?.liveDeliveryAudience,
      );
      const eventSeed = "traceSeed" in event ? event.traceSeed : undefined;
      const contextSeed = snapshot?.traceSeed ?? targetContext?.get(SessionTraceSeedKey);
      const contextTraceState = resolveForwardedTraceSeed(
        contextSeed,
        snapshot?.forwardedTracePolicy,
      );
      const eventTraceState = resolveForwardedTraceSeed(
        eventSeed,
        contextTraceState?.forwardedTracePolicy ?? snapshot?.forwardedTracePolicy,
      );
      const forwardedTracePolicy =
        eventTraceState?.forwardedTracePolicy ??
        contextTraceState?.forwardedTracePolicy ??
        snapshot?.forwardedTracePolicy;
      const effective = resolveEffectiveTraceContent({
        trace: snapshot?.conversation
          ? { agentName: snapshot.agentName, ...snapshot.conversation }
          : {
              agentName: "eve",
              audience,
              channel: { kind: "unknown" },
              environment: input.environment,
              principalType: "unknown",
            },
        audience,
        ...(contextSeed !== undefined && { traceSeed: contextSeed }),
        ...(eventSeed !== undefined && { eventTraceSeed: eventSeed }),
        ...(snapshot?.parentTraceContext !== undefined && {
          parentTraceContext: snapshot.parentTraceContext,
        }),
        ...(session?.decision !== undefined
          ? { persistedSessionDecision: session.decision }
          : snapshot?.persistedSessionDecision !== undefined
            ? { persistedSessionDecision: snapshot.persistedSessionDecision }
            : session?.context !== undefined && eventSeed === undefined && contextSeed === undefined
              ? { traceSeed: session.context }
              : undefined),
        ...(forwardedTracePolicy !== undefined && { forwardedTracePolicy }),
        bindingCeiling: { recordInputs: input.recordInputs, recordOutputs: input.recordOutputs },
        inheritScopeDecision: true,
        applyCallerCapture: false,
        fallback: "drop",
      });
      if (!effective.emit) return withoutInstrumentationContent(event);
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
        effective.decision,
        { audience, environment: input.environment },
        { applyAudienceCeiling: false },
      );
    },
    async forOperation(
      scope: Pick<InstrumentationScope, "sessionId" | "channelAudience">,
      context?: ContextReader,
    ) {
      const store = bindTraceStateStore(input.stateStore, context);
      const session = await store.get("session", scope.sessionId);
      const seed = context?.get(SessionTraceSeedKey);
      const resolvedSeed = resolveForwardedTraceSeed(seed);
      const audience = normalizeChannelAudience(
        scope.channelAudience ??
          context?.get(ConversationContextKey)?.audience ??
          session?.channelAudience,
      );
      const hasExplicitDecision =
        resolvedSeed?.decision !== undefined || session?.decision !== undefined;
      if (!hasExplicitDecision) {
        return { recordInputs: false, recordOutputs: false };
      }
      const effective = resolveEffectiveTraceContent({
        trace: {
          agentName: "eve",
          audience,
          channel: { kind: "unknown" },
          environment: input.environment,
          principalType: "unknown",
        },
        audience,
        ...(seed !== undefined && resolvedSeed?.decision !== undefined && { traceSeed: seed }),
        ...(session?.decision !== undefined && { persistedSessionDecision: session.decision }),
        ...(resolvedSeed?.forwardedTracePolicy !== undefined && {
          forwardedTracePolicy: readForwardedTraceAssertion(resolvedSeed.forwardedTracePolicy),
        }),
        bindingCeiling: { recordInputs: input.recordInputs, recordOutputs: input.recordOutputs },
        inheritScopeDecision: true,
        applyCallerCapture: false,
        fallback: "drop",
      });
      return {
        recordInputs: effective.recordInputs,
        recordOutputs: effective.recordOutputs,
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
