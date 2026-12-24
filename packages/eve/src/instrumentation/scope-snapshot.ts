import type { ConversationContext } from "#context/conversation-context.js";
import { ConversationContextKey } from "#context/conversation-context.js";
import type { ContextAccessor, ContextReader } from "#context/key.js";
import {
  AgentIdentityKey,
  AuthKey,
  ChannelInstrumentationKey,
  ConversationIdKey,
  InitiatorAuthKey,
  ParentSessionKey,
  ParentTraceContextKey,
  ScheduleIdKey,
  SessionCallbackKey,
  SessionIdKey,
  SessionKey,
  SessionTitleKey,
  SessionTraceSeedKey,
  type SessionTraceSeed,
} from "#context/keys.js";
import { RuntimeActionSettlementTimesKey } from "#execution/runtime-action-settlement-state.js";
import { ChannelKey, SessionAgentKey } from "#execution/session/runtime-context-keys.js";
import {
  bindTraceStateStore,
  type AgentTraceStateStore,
} from "#instrumentation/tracing/eve/agent-trace-state.js";
import type { ChannelAudience } from "#shared/channel-audience.js";
import {
  readForwardedTraceAssertion,
  readInstrumentationDecision,
  resolveForwardedTraceSeed,
  type EffectiveTraceContentInput,
  type ForwardedTraceAssertion,
  type InstrumentationDecision,
  type TraceContentCaptureFlags,
} from "#shared/trace-policy.js";

export interface InstrumentationScopeSnapshot {
  readonly agentName: string;
  readonly conversation: ConversationContext;
  readonly audience: ChannelAudience;
  readonly context: ContextReader;
  readonly stateContext?: ContextAccessor;
  readonly traceSeed?: SessionTraceSeed;
  readonly parentTraceContext?: SessionTraceSeed;
  readonly persistedSessionDecision?: InstrumentationDecision;
  readonly forwardedTracePolicy?: ForwardedTraceAssertion;
  readonly callerCapture?: TraceContentCaptureFlags;
  readonly liveDeliveryAudience: ChannelAudience;
}

const SNAPSHOT_KEYS = [
  SessionTraceSeedKey,
  ParentTraceContextKey,
  ConversationContextKey,
  ChannelInstrumentationKey,
  AuthKey,
  InitiatorAuthKey,
  SessionKey,
  SessionIdKey,
  SessionAgentKey,
  AgentIdentityKey,
  ScheduleIdKey,
  ParentSessionKey,
  SessionCallbackKey,
  SessionTitleKey,
  ChannelKey,
  ConversationIdKey,
  RuntimeActionSettlementTimesKey,
] as const;

export function asContextAccessor(context: ContextReader | undefined): ContextAccessor | undefined {
  return context !== undefined && "set" in context && typeof context.set === "function"
    ? (context as ContextAccessor)
    : undefined;
}

export function snapshotContextReader(context: ContextReader): ContextReader {
  const values = new Map<string, unknown>();
  for (const key of SNAPSHOT_KEYS) {
    const value = context.get(key as never);
    if (value !== undefined) values.set(key.name, value);
  }
  return {
    get: (key) => (values.has(key.name) ? (values.get(key.name) as never) : context.get(key)),
    has: (key) => values.has(key.name) || context.has(key),
    require: (key) => {
      if (values.has(key.name)) return values.get(key.name) as never;
      return context.require(key);
    },
  };
}

export interface CreateInstrumentationScopeSnapshotInput {
  readonly context?: ContextReader;
  readonly stateContext?: ContextAccessor;
  readonly agentName: string;
  readonly conversation: ConversationContext;
  readonly persistedSessionDecision?: unknown;
  readonly callerCapture?: TraceContentCaptureFlags;
  readonly liveDeliveryAudience?: ChannelAudience;
}

const EMPTY_CONTEXT_READER: ContextReader = {
  get: () => undefined,
  has: () => false,
  require: (key) => {
    throw new Error(`Context key "${key.name}" is not set.`);
  },
};

export function createInstrumentationScopeSnapshotSync(
  input: CreateInstrumentationScopeSnapshotInput,
): InstrumentationScopeSnapshot {
  const frozen =
    input.context === undefined ? EMPTY_CONTEXT_READER : snapshotContextReader(input.context);
  const stateContext = input.stateContext ?? asContextAccessor(input.context);
  const parentTraceContext = frozen.get(ParentTraceContextKey);
  const storedSeed = frozen.get(SessionTraceSeedKey);
  const seedState = resolveForwardedTraceSeed(
    storedSeed,
    readForwardedTraceAssertion(parentTraceContext?.forwardedTracePolicy),
  );
  const traceSeed =
    storedSeed === undefined || seedState === undefined
      ? undefined
      : { ...storedSeed, ...seedState };
  const persistedSessionDecision = readInstrumentationDecision(input.persistedSessionDecision);
  const forwardedTracePolicy =
    readForwardedTraceAssertion(traceSeed?.forwardedTracePolicy) ??
    readForwardedTraceAssertion(parentTraceContext?.forwardedTracePolicy);
  return {
    agentName: input.agentName,
    conversation: input.conversation,
    audience: input.conversation.audience,
    context: frozen,
    ...(stateContext !== undefined && { stateContext }),
    ...(traceSeed !== undefined && { traceSeed }),
    ...(parentTraceContext !== undefined && { parentTraceContext }),
    ...(persistedSessionDecision !== undefined && { persistedSessionDecision }),
    ...(forwardedTracePolicy !== undefined && { forwardedTracePolicy }),
    ...(input.callerCapture !== undefined && { callerCapture: input.callerCapture }),
    liveDeliveryAudience: input.liveDeliveryAudience ?? input.conversation.audience,
  };
}

export async function createInstrumentationScopeSnapshot(
  input: CreateInstrumentationScopeSnapshotInput & {
    readonly stateStore?: AgentTraceStateStore;
    readonly sessionId?: string;
  },
): Promise<InstrumentationScopeSnapshot> {
  const targetCtx = input.stateContext ?? input.context;
  const persisted =
    input.persistedSessionDecision !== undefined
      ? input.persistedSessionDecision
      : input.sessionId === undefined || input.stateStore === undefined
        ? undefined
        : (await bindTraceStateStore(input.stateStore, targetCtx).get("session", input.sessionId))
            ?.decision;
  return createInstrumentationScopeSnapshotSync({
    ...input,
    persistedSessionDecision: persisted,
  });
}

export function snapshotToResolverInput(
  snapshot: InstrumentationScopeSnapshot,
  overrides: Partial<EffectiveTraceContentInput> = {},
): EffectiveTraceContentInput {
  return {
    trace: { agentName: snapshot.agentName, ...snapshot.conversation },
    audience: snapshot.liveDeliveryAudience,
    ...(snapshot.traceSeed !== undefined && { traceSeed: snapshot.traceSeed }),
    ...(snapshot.parentTraceContext !== undefined && {
      parentTraceContext: snapshot.parentTraceContext,
    }),
    ...(snapshot.persistedSessionDecision !== undefined && {
      persistedSessionDecision: snapshot.persistedSessionDecision,
    }),
    ...(snapshot.forwardedTracePolicy !== undefined && {
      forwardedTracePolicy: snapshot.forwardedTracePolicy,
    }),
    ...(snapshot.callerCapture !== undefined && { callerCapture: snapshot.callerCapture }),
    ...overrides,
  };
}
