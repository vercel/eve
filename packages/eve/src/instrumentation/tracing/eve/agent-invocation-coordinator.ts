import type { SessionTraceSeed } from "#channel/types.js";
import { ConversationIdKey } from "#context/keys.js";
import { readConversationId } from "#context/conversation-identity.js";
import type { ChannelAudience } from "#shared/channel-audience.js";
import type { ConversationContext } from "#context/conversation-context.js";
import { readForwardedTraceAssertion, resolveEffectiveTraceContent } from "#shared/trace-policy.js";
import {
  readActionTraceContext,
  readTurnTraceContext,
} from "#instrumentation/tracing/eve/agent-trace-context-store.js";

export interface AgentChildTraceDispatch {
  readonly conversationId?: string;
  readonly originAudience: ChannelAudience;
  readonly parentTraceContext?: SessionTraceSeed;
}

export function resolveToolCallAgentTrace(input: {
  readonly callId: string;
  readonly conversation?: ConversationContext;
  readonly serializedContext: Record<string, unknown>;
  readonly sessionId: string;
  readonly turnId: string;
}): AgentChildTraceDispatch {
  const { serializedContext, sessionId, turnId } = input;
  const stored =
    readActionTraceContext(serializedContext, sessionId, turnId, input.callId) ??
    readTurnTraceContext(serializedContext, sessionId, turnId);
  const liveAudience = input.conversation?.audience ?? "unknown";
  const environment = input.conversation?.environment ?? "production";
  const forwardedTracePolicy = readForwardedTraceAssertion(stored?.forwardedTracePolicy);
  const parentTraceContext =
    stored?.decision === undefined
      ? stored
      : {
          ...stored,
          decision: resolveEffectiveTraceContent({
            trace: {
              agentName: "eve",
              audience: liveAudience,
              channel: { kind: input.conversation?.channel.kind ?? "unknown" },
              environment,
              principalType: input.conversation?.principalType ?? "unknown",
            },
            audience: liveAudience,
            traceSeed: stored,
            ...(forwardedTracePolicy !== undefined && { forwardedTracePolicy }),
            inheritScopeDecision: true,
            applyCallerCapture: false,
            applyLiveAudienceCeiling: true,
          }).decision,
        };
  return {
    conversationId: readConversationId(serializedContext[ConversationIdKey.name]),
    originAudience: forwardedTracePolicy?.originAudience ?? liveAudience,
    parentTraceContext,
  };
}
