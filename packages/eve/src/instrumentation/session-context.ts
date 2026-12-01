import { boundedPrincipalId } from "#compiled/@vercel/agent-runs/otel.js";
import type { SessionAuthContext, SessionCallback, SessionParent } from "#channel/types.js";
import type { AlsContext } from "#context/container.js";
import type { ContextReader } from "#context/key.js";
import {
  AuthKey,
  ChannelInstrumentationKey,
  InitiatorAuthKey,
  ParentSessionKey,
  ParentTraceContextKey,
  ScheduleIdKey,
  SessionCallbackKey,
  SessionTitleKey,
  SessionTraceSeedKey,
  type SessionTraceSeed,
} from "#context/keys.js";
import {
  isInstrumentationPrincipalType,
  type InstrumentationParentLineage,
  type InstrumentationPrincipalSummary,
} from "#instrumentation/lifecycle.js";
import { resolveInstrumentationEnvironment } from "#internal/application/dev-environment.js";
import { ChannelKey } from "#runtime/sessions/runtime-context-keys.js";
import {
  ConversationContextKey,
  resolveConversationContext,
  type ConversationContext,
} from "#shared/conversation-context.js";
import {
  readForwardedTraceAssertion,
  resolveForwardedTraceSeed,
} from "#shared/forwarded-trace-policy.js";
import {
  shouldCaptureInstrumentationContent,
  type InstrumentationContentContext,
} from "#shared/instrumentation-content.js";
import {
  readInstrumentationDecision,
  type InstrumentationDecision,
} from "#shared/instrumentation-decision.js";
import {
  isSampledTrace,
  resolveTracePolicy,
  resolveTracePolicyDecision,
} from "#shared/trace-policy.js";
import { isSubagentAdapterState } from "#subagents/adapter-state.js";
import type { OtelHarnessSettings } from "#tracing/eve/otel-declaration.js";

export function resolveParentLineage(
  parent: SessionParent | undefined,
  adapter: { readonly state?: unknown } | undefined,
  callback?: SessionCallback,
): InstrumentationParentLineage | undefined {
  if (parent === undefined) return undefined;
  const subagent = isSubagentAdapterState(adapter?.state) ? adapter.state : undefined;
  return {
    callId: callback?.callId ?? subagent?.callId ?? parent.callId,
    sessionId: parent.sessionId,
    subagentName: callback?.subagentName ?? subagent?.subagentName,
    turnId: parent.turn.id,
  };
}

export function instrumentationPrincipal(
  principalType: string,
  principalId: string | undefined,
): InstrumentationPrincipalSummary {
  const type =
    isInstrumentationPrincipalType(principalType) && principalType !== "none"
      ? principalType
      : "other";
  const id = boundedPrincipalId(principalId);
  return id === undefined ? { type } : { id, type };
}

export function summarizeInstrumentationPrincipal(
  principal: SessionAuthContext | null | undefined,
  content: InstrumentationContentContext,
): InstrumentationPrincipalSummary | undefined {
  if (principal === undefined) return undefined;
  if (principal === null) return { type: "none" };
  return instrumentationPrincipal(
    principal.principalType,
    shouldCaptureInstrumentationContent(content) ? principal.principalId : undefined,
  );
}

export function applyPrincipalTraceDecision(
  principal: InstrumentationPrincipalSummary | undefined,
  decision: InstrumentationDecision | undefined,
): InstrumentationPrincipalSummary | undefined {
  if (principal === undefined) return undefined;
  return principal.type !== "none" &&
    decision?.action === "record" &&
    decision.recordInputs &&
    decision.recordOutputs
    ? principal
    : { type: principal.type };
}

export function readInstrumentationPrincipals(
  ctx: ContextReader,
  content: InstrumentationContentContext,
  decision: InstrumentationDecision = resolveTracePolicyDecision(true, content),
) {
  return {
    currentPrincipal: applyPrincipalTraceDecision(
      summarizeInstrumentationPrincipal(ctx.get(AuthKey), content),
      decision,
    ),
    initiatorPrincipal: applyPrincipalTraceDecision(
      summarizeInstrumentationPrincipal(ctx.get(InitiatorAuthKey), content),
      decision,
    ),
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
  if (traceSeed !== undefined)
    return resolveTracePolicyDecision(isSampledTrace(traceSeed), conversation);
  return resolveTracePolicy(settings.tracePolicy, { agentName, ...conversation });
}

export function readInstrumentationSessionContext(ctx: AlsContext) {
  const storedSeed = ctx.get(SessionTraceSeedKey);
  const resolvedState = resolveForwardedTraceSeed(storedSeed);
  const traceSeed =
    storedSeed === undefined || resolvedState === undefined
      ? undefined
      : { ...storedSeed, ...resolvedState };
  const parent = ctx.get(ParentSessionKey);
  const channel = ctx.get(ChannelKey);
  const instrumentation = ctx.get(ChannelInstrumentationKey);
  const forwardedTracePolicy = readForwardedTraceAssertion(traceSeed?.forwardedTracePolicy);
  const conversation = resolveConversationContext(ctx.get(ConversationContextKey), {
    channelKind: instrumentation?.kind,
    environment: resolveInstrumentationEnvironment(),
    forwardedTracePolicy,
    principalType: ctx.get(AuthKey)?.principalType,
  });
  return {
    audience: conversation.audience,
    channel,
    conversation,
    context: ctx,
    forwardedTracePolicy,
    instrumentation,
    parent,
    parentLineage: resolveParentLineage(parent, channel, ctx.get(SessionCallbackKey)),
    parentTraceContext: ctx.get(ParentTraceContextKey),
    principals: readInstrumentationPrincipals(ctx, conversation, traceSeed?.decision),
    scheduleId: ctx.get(ScheduleIdKey),
    title: ctx.get(SessionTitleKey),
    traceSeed,
  };
}
