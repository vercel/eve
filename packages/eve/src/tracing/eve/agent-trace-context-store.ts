import type { SpanContext } from "#compiled/@opentelemetry/api/index.js";
import type { SessionTraceSeed } from "#channel/types.js";
import { contextStorage, loadContext } from "#context/container.js";
import { ContextKey, type ContextAccessor } from "#context/key.js";
import { ConversationIdKey, SessionTraceSeedKey } from "#context/keys.js";
import type { SessionStateMap } from "#harness/types.js";
import { getBlockingWorkflowToolRuns } from "#harness/workflow-tool-runs.js";
import { actionIdempotencyKey } from "#instrumentation/lifecycle.js";
import { createLogger } from "#internal/logging.js";
import type { ChannelAudience } from "#shared/channel-audience.js";
import type { ConversationContext } from "#shared/conversation-context.js";
import { readConversationId } from "#shared/conversation-identity.js";
import {
  applyLiveDeliveryAudienceCeiling,
  decisionToTraceContentCeiling,
  readForwardedTraceAssertion,
  resolveForwardedTraceSeed,
} from "#shared/forwarded-trace-policy.js";
import type { InstrumentationDecision } from "#shared/instrumentation-decision.js";
import { parseJsonObject, type JsonObject } from "#shared/json.js";
import type {
  AgentActionTraceState,
  AgentSessionTraceState,
  AgentTraceStateStore,
  AgentTraceValues,
  AgentTurnTraceState,
} from "#tracing/eve/agent-trace-state.js";

export const AGENT_TRACE_CONTEXT_KEY = "eve.harness.agentTrace";

type Entry =
  | { kind: "session"; value: AgentSessionTraceState }
  | { kind: "turn"; value: AgentTurnTraceState }
  | { kind: "checkpoint"; value: AgentTraceValues["checkpoint"] }
  | { kind: "action"; value: AgentActionTraceState; active: boolean; retained: boolean };

interface State {
  readonly entries: Readonly<Record<string, Entry>>;
}

const KINDS = new Set(["session", "turn", "checkpoint", "action"]);
const keyOf = (kind: Entry["kind"], key: string) => JSON.stringify([kind, key]);
const storedKind = (kind: keyof AgentTraceValues): Entry["kind"] =>
  kind === "anchor" ? "action" : kind;

const valueOf = <K extends Entry["kind"]>(
  state: State | undefined,
  kind: K,
  key: string,
): AgentTraceValues[K] | undefined =>
  state?.entries[keyOf(kind, key)]?.value as AgentTraceValues[K] | undefined;

function deserialize(data: unknown): State {
  try {
    const state = parseJsonObject(data);
    if (typeof state.entries !== "object" || state.entries === null || Array.isArray(state.entries))
      return { entries: {} };
    const entries: Record<string, Entry> = {};
    for (const [key, value] of Object.entries(state.entries)) {
      if (value === null || typeof value !== "object" || Array.isArray(value)) continue;
      const record = value as JsonObject;
      if (
        typeof record.kind === "string" &&
        KINDS.has(record.kind) &&
        record.value !== null &&
        typeof record.value === "object" &&
        !Array.isArray(record.value)
      )
        entries[key] = value as object as Entry;
    }
    return { entries };
  } catch {
    return { entries: {} };
  }
}

const AgentTraceContextKey = new ContextKey<State>(AGENT_TRACE_CONTEXT_KEY, {
  codec: { deserialize, serialize: (state) => state },
});

export const currentTraceSessionId = (runId: string): string | undefined =>
  valueOf(contextStorage.getStore()?.get(AgentTraceContextKey), "session", runId)?.traceSessionId;

export const readSessionTraceDecision = (
  ctx: ContextAccessor,
  sessionId: string,
): InstrumentationDecision | undefined =>
  valueOf(ctx.get(AgentTraceContextKey), "session", sessionId)?.decision;

export function pruneAgentTraceState(
  ctx: ContextAccessor,
  sessionId: string,
  sessionState: SessionStateMap | undefined,
): void {
  try {
    const state = ctx.get(AgentTraceContextKey);
    if (state === undefined) return;
    const calls = new Set(getBlockingWorkflowToolRuns(sessionState).map((run) => run.callId));
    const entries = Object.fromEntries(
      Object.entries(state.entries).filter(
        ([, entry]) =>
          entry.kind !== "action" ||
          entry.value.sessionId !== sessionId ||
          entry.active ||
          calls.has(entry.value.callId),
      ),
    );
    ctx.set(AgentTraceContextKey, { ...state, entries });
  } catch (error) {
    createLogger("tracing.retention").warn(
      "could not reconcile trace ownership; preserving trace state",
      { error },
    );
  }
}

export function preserveSerializedAgentTraceState(
  original: Record<string, unknown>,
  interrupted: Record<string, unknown>,
): Record<string, unknown> {
  const traceState = interrupted[AgentTraceContextKey.name];
  return traceState === undefined
    ? original
    : { ...original, [AgentTraceContextKey.name]: traceState };
}

function withTraceDecision(
  serializedContext: Readonly<Record<string, unknown>>,
  context: SpanContext,
  storedDecision?: InstrumentationDecision,
): SessionTraceSeed {
  const seed = serializedContext[SessionTraceSeedKey.name] as SessionTraceSeed | undefined;
  const traceState = resolveForwardedTraceSeed({
    decision: storedDecision ?? seed?.decision,
    forwardedTracePolicy: seed?.forwardedTracePolicy,
    traceFlags: context.traceFlags,
  })!;
  const ceiling = decisionToTraceContentCeiling(traceState.decision);
  const forwardedTracePolicy =
    traceState.forwardedTracePolicy === undefined
      ? undefined
      : ceiling === undefined
        ? traceState.forwardedTracePolicy
        : { ...traceState.forwardedTracePolicy, ceiling };
  return {
    ...context,
    traceFlags: traceState.traceFlags,
    ...(traceState.decision !== undefined && { decision: traceState.decision }),
    ...(forwardedTracePolicy !== undefined && { forwardedTracePolicy }),
  };
}

function stateOf(serializedContext: Readonly<Record<string, unknown>>): State | undefined {
  const raw = serializedContext[AgentTraceContextKey.name];
  return raw === undefined ? undefined : deserialize(raw);
}

export function readTurnTraceContext(
  serializedContext: Readonly<Record<string, unknown>>,
  sessionId: string,
  turnId: string,
): SessionTraceSeed | undefined {
  const state = stateOf(serializedContext);
  const turn = state && valueOf(state, "turn", JSON.stringify([sessionId, turnId]));
  return (
    turn &&
    withTraceDecision(
      serializedContext,
      turn.context,
      valueOf(state, "session", sessionId)?.decision,
    )
  );
}

export function readActionTraceContext(
  serializedContext: Readonly<Record<string, unknown>>,
  sessionId: string,
  turnId: string,
  callId: string,
): SessionTraceSeed | undefined {
  const state = stateOf(serializedContext);
  const action = state && valueOf(state, "action", actionIdempotencyKey(sessionId, turnId, callId));
  return (
    action &&
    withTraceDecision(
      serializedContext,
      { ...action.context, isRemote: false },
      valueOf(state, "session", action.sessionId)?.decision,
    )
  );
}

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
  const stored =
    readActionTraceContext(input.serializedContext, input.sessionId, input.turnId, input.callId) ??
    readTurnTraceContext(input.serializedContext, input.sessionId, input.turnId);
  const liveAudience = input.conversation?.audience ?? "unknown";
  const forwardedTracePolicy = readForwardedTraceAssertion(stored?.forwardedTracePolicy);
  return {
    conversationId: readConversationId(input.serializedContext[ConversationIdKey.name]),
    originAudience: forwardedTracePolicy?.originAudience ?? liveAudience,
    parentTraceContext:
      stored?.decision === undefined
        ? stored
        : {
            ...stored,
            decision: applyLiveDeliveryAudienceCeiling(
              stored.decision,
              liveAudience,
              forwardedTracePolicy,
              input.conversation?.environment ?? "production",
            ),
          },
  };
}

const updateState = (update: (state: State) => State): void => {
  loadContext().set(AgentTraceContextKey, (state) => update(state ?? { entries: {} }));
};

export class ContextAgentTraceStateStore implements AgentTraceStateStore {
  get<K extends keyof AgentTraceValues>(kind: K, key: string): AgentTraceValues[K] | undefined {
    const entry = contextStorage.getStore()?.get(AgentTraceContextKey)?.entries[
      keyOf(storedKind(kind), key)
    ];
    if (
      entry === undefined ||
      (entry.kind === "action" && !(kind === "anchor" ? entry.retained : entry.active))
    )
      return undefined;
    return entry.value as AgentTraceValues[K];
  }
  set<K extends keyof AgentTraceValues>(kind: K, key: string, value: AgentTraceValues[K]): void {
    updateState((state) => {
      const id = keyOf(storedKind(kind), key);
      const previous = state.entries[id];
      const entry: Entry =
        kind === "action" || kind === "anchor"
          ? {
              kind: "action",
              value: value as AgentActionTraceState,
              active: kind === "action" || (previous?.kind === "action" && previous.active),
              retained: kind === "anchor" || (previous?.kind === "action" && previous.retained),
            }
          : ({ kind, value } as Entry);
      return { ...state, entries: { ...state.entries, [id]: entry } };
    });
  }
  delete(kind: keyof AgentTraceValues, key: string): void {
    updateState((state) => {
      const id = keyOf(storedKind(kind), key);
      const entry = state.entries[id];
      const entries = { ...state.entries };
      if (entry?.kind === "action" && kind === "action" && entry.retained)
        entries[id] = { ...entry, active: false };
      else if (entry?.kind === "action" && kind === "anchor" && entry.active)
        entries[id] = { ...entry, retained: false };
      else delete entries[id];
      return { ...state, entries };
    });
  }
  update<K extends keyof AgentTraceValues>(
    kind: K,
    key: string,
    update: (value: AgentTraceValues[K]) => AgentTraceValues[K],
  ): void {
    const value = this.get(kind, key);
    if (value !== undefined) this.set(kind, key, update(value));
  }
  entries<K extends keyof AgentTraceValues>(kind: K): [string, AgentTraceValues[K]][] {
    const entries = contextStorage.getStore()?.get(AgentTraceContextKey)?.entries ?? {};
    return Object.entries(entries).flatMap(([key, entry]) =>
      entry.kind === storedKind(kind) &&
      (entry.kind !== "action" || (kind === "anchor" ? entry.retained : entry.active))
        ? [[JSON.parse(key)[1] as string, entry.value as AgentTraceValues[K]]]
        : [],
    );
  }
}
