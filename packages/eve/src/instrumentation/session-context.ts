import type { AlsContext } from "#context/container.js";
import {
  ChannelInstrumentationKey,
  OccurrenceIdKey,
  ParentSessionKey,
  ParentTraceContextKey,
  AuthKey,
  ScheduleIdKey,
  SessionCallbackKey,
  SessionTitleKey,
  SessionTraceSeedKey,
} from "#context/keys.js";
import {
  ConversationContextKey,
  resolveConversationContext,
} from "#context/conversation-context.js";
import { resolveInstrumentationEnvironment } from "#internal/application/dev-environment.js";
import { resolveParentLineage } from "#instrumentation/parent-lineage.js";
import { readInstrumentationPrincipals } from "#instrumentation/principal-summary.js";
import { ChannelKey } from "#execution/session/runtime-context-keys.js";
import { readForwardedTraceAssertion, resolveForwardedTraceSeed } from "#shared/trace-policy.js";

export function readInstrumentationSessionContext(context: AlsContext) {
  const parentTraceContext = context.get(ParentTraceContextKey);
  const storedTraceSeed = context.get(SessionTraceSeedKey);
  const resolvedTraceState = resolveForwardedTraceSeed(
    storedTraceSeed,
    parentTraceContext?.forwardedTracePolicy,
  );
  const traceSeed =
    storedTraceSeed === undefined || resolvedTraceState === undefined
      ? undefined
      : { ...storedTraceSeed, ...resolvedTraceState };
  const parent = context.get(ParentSessionKey);
  const channel = context.get(ChannelKey);
  const instrumentation = context.get(ChannelInstrumentationKey);
  const forwardedTracePolicy =
    readForwardedTraceAssertion(traceSeed?.forwardedTracePolicy) ??
    readForwardedTraceAssertion(parentTraceContext?.forwardedTracePolicy);
  const conversation = resolveConversationContext(context.get(ConversationContextKey), {
    channelKind: instrumentation?.kind,
    environment: resolveInstrumentationEnvironment(),
    forwardedTracePolicy,
    principalType: context.get(AuthKey)?.principalType,
  });
  return {
    audience: conversation.audience,
    channel,
    conversation,
    context,
    forwardedTracePolicy,
    instrumentation,
    parent,
    parentLineage: resolveParentLineage(parent, channel, context.get(SessionCallbackKey)),
    parentTraceContext: context.get(ParentTraceContextKey),
    principals: readInstrumentationPrincipals(context, conversation, traceSeed?.decision),
    scheduleId: context.get(ScheduleIdKey),
    scheduleOccurrenceId: context.get(OccurrenceIdKey),
    title: context.get(SessionTitleKey),
    traceSeed,
  };
}
