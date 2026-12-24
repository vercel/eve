import type { SpanContext } from "@opentelemetry/api";

import { ContextKey, type ContextAccessor, type ContextReader } from "#context/key.js";
import { SessionTraceSeedKey, type SessionTraceSeed } from "#context/keys.js";
import {
  bindTraceStateStore,
  type AgentActionTraceState,
  type AgentTraceStateStore,
  type AgentTraceValues,
  type AgentSessionTraceState,
  type AgentTurnTraceState,
} from "#instrumentation/tracing/eve/agent-trace-state.js";
import { actionIdempotencyKey } from "#instrumentation/idempotency.js";
import type { SessionStateMap } from "#harness/types.js";
import { activeWorkflowRunCallIds } from "#execution/tools/workflow/continuation-state.js";

import { createLogger } from "#context/logging.js";
import type { InstrumentationDecision } from "#shared/trace-policy.js";
import {
  decisionToTraceContentCeiling,
  readInstrumentationDecision,
  resolveForwardedTraceSeed,
} from "#shared/trace-policy.js";
import { parseJsonObject } from "#shared/json.js";

export const AGENT_TRACE_CONTEXT_KEY = "eve.harness.agentTrace";
interface AgentTraceContextState {
  readonly entries: Readonly<Record<string, AgentTraceEntry>>;
}
type AgentTraceEntry =
  | { kind: "session"; value: AgentSessionTraceState }
  | { kind: "turn"; value: AgentTurnTraceState }
  | { kind: "checkpoint"; value: AgentTraceValues["checkpoint"] }
  | { kind: "action"; value: AgentActionTraceState; active: boolean; retained: boolean };
const traceStateKey = (kind: AgentTraceEntry["kind"], key: string) => JSON.stringify([kind, key]);
function traceStateValue<K extends AgentTraceEntry["kind"]>(
  state: AgentTraceContextState | undefined,
  kind: K,
  key: string,
): AgentTraceValues[K] | undefined {
  return state?.entries[traceStateKey(kind, key)]?.value as AgentTraceValues[K] | undefined;
}
const emptyAgentTraceContextState = (): AgentTraceContextState => ({ entries: {} });
function deserializeAgentTraceContextState(data: unknown): AgentTraceContextState {
  try {
    const state = parseJsonObject(data);
    if (typeof state.entries !== "object" || state.entries === null || Array.isArray(state.entries))
      return emptyAgentTraceContextState();
    const entries: Record<string, AgentTraceEntry> = {};
    for (const [key, value] of Object.entries(state.entries)) {
      if (value === null || typeof value !== "object" || Array.isArray(value)) continue;
      const record = value as import("#shared/json.js").JsonObject;
      if (
        record.kind !== "session" &&
        record.kind !== "turn" &&
        record.kind !== "checkpoint" &&
        record.kind !== "action"
      )
        continue;
      if (record.value === null || typeof record.value !== "object" || Array.isArray(record.value))
        continue;
      entries[key] = value as object as AgentTraceEntry;
    }
    return { entries };
  } catch {
    return emptyAgentTraceContextState();
  }
}

const AgentTraceContextKey = new ContextKey<AgentTraceContextState>(AGENT_TRACE_CONTEXT_KEY, {
  codec: {
    deserialize: deserializeAgentTraceContextState,
    serialize: (state) => state,
  },
});

export async function readPersistedSessionDecision(
  store: AgentTraceStateStore,
  context: ContextReader | undefined,
  sessionId: string,
): Promise<InstrumentationDecision | undefined> {
  const entry = await bindTraceStateStore(store, context).get("session", sessionId);
  return readInstrumentationDecision(entry?.decision);
}

export function pruneAgentTraceState(
  context: ContextAccessor,
  sessionId: string,
  sessionState: SessionStateMap | undefined,
): void {
  try {
    pruneTraceOwnership(context, sessionId, sessionState);
  } catch (error) {
    createLogger("tracing.retention").warn(
      "could not reconcile trace ownership; preserving trace state",
      { error },
    );
  }
}

function pruneTraceOwnership(
  context: ContextAccessor,
  sessionId: string,
  sessionState: SessionStateMap | undefined,
): void {
  const state = context.get(AgentTraceContextKey);
  if (state === undefined) return;
  const calls = new Set(activeWorkflowRunCallIds(sessionState));
  const entries = Object.fromEntries(
    Object.entries(state.entries).filter(
      ([, entry]) =>
        entry.kind !== "action" ||
        entry.value.sessionId !== sessionId ||
        entry.active ||
        calls.has(entry.value.callId),
    ),
  );
  context.set(AgentTraceContextKey, { ...state, entries });
}

export function readSessionTraceDecision(
  context: ContextReader,
  sessionId: string,
): InstrumentationDecision | undefined {
  return traceStateValue(context.get(AgentTraceContextKey), "session", sessionId)?.decision;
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

export function readTurnTraceContext(
  serializedContext: Readonly<Record<string, unknown>>,
  sessionId: string,
  turnId: string,
): SessionTraceSeed | undefined {
  const raw = serializedContext[AgentTraceContextKey.name];
  if (raw === undefined) return undefined;
  const state = deserializeAgentTraceContextState(raw);
  const turn = traceStateValue(state, "turn", JSON.stringify([sessionId, turnId]));
  return turn === undefined
    ? undefined
    : withTraceDecision(
        serializedContext,
        turn.context,
        traceStateValue(state, "session", sessionId)?.decision,
      );
}

export function readActionTraceContext(
  serializedContext: Readonly<Record<string, unknown>>,
  sessionId: string,
  turnId: string,
  callId: string,
): SessionTraceSeed | undefined {
  const raw = serializedContext[AgentTraceContextKey.name];
  if (raw === undefined) return undefined;
  const state = deserializeAgentTraceContextState(raw);
  const key = actionIdempotencyKey(sessionId, turnId, callId);
  const action = traceStateValue(state, "action", key);
  if (action === undefined) return undefined;
  return withTraceDecision(
    serializedContext,
    { ...action.context, isRemote: false },
    traceStateValue(state, "session", action.sessionId)?.decision,
  );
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
  const decision = traceState.decision;
  const forwardedTracePolicy = traceState.forwardedTracePolicy;
  const ceiling = decisionToTraceContentCeiling(decision);
  const resolvedContext = { ...context, traceFlags: traceState.traceFlags };
  if (forwardedTracePolicy === undefined) {
    return decision === undefined ? resolvedContext : { ...resolvedContext, decision };
  }
  const narrowedForwardedTracePolicy =
    ceiling === undefined ? forwardedTracePolicy : { ...forwardedTracePolicy, ceiling };
  if (decision === undefined) {
    return { ...resolvedContext, forwardedTracePolicy: narrowedForwardedTracePolicy };
  }
  return {
    ...resolvedContext,
    decision,
    forwardedTracePolicy: narrowedForwardedTracePolicy,
  };
}

export class ContextAgentTraceStateStore implements AgentTraceStateStore {
  readonly #context?: ContextReader;

  constructor(context?: ContextReader) {
    this.#context = context;
  }

  forContext(context: ContextReader | undefined): AgentTraceStateStore {
    return new ContextAgentTraceStateStore(context);
  }

  get<K extends keyof AgentTraceValues>(kind: K, key: string): AgentTraceValues[K] | undefined {
    const entry =
      this.#context?.get(AgentTraceContextKey)?.entries[
        traceStateKey(kind === "anchor" ? "action" : kind, key)
      ];
    if (
      entry === undefined ||
      (entry.kind === "action" && !(kind === "anchor" ? entry.retained : entry.active))
    )
      return undefined;
    return entry.value as AgentTraceValues[K];
  }
  set<K extends keyof AgentTraceValues>(kind: K, key: string, value: AgentTraceValues[K]): void {
    updateState(this.#context, (state) => {
      const id = traceStateKey(kind === "anchor" ? "action" : kind, key);
      const previous = state.entries[id];
      const entry: AgentTraceEntry =
        kind === "action" || kind === "anchor"
          ? {
              kind: "action",
              value: value as AgentActionTraceState,
              active: kind === "action" || (previous?.kind === "action" && previous.active),
              retained: kind === "anchor" || (previous?.kind === "action" && previous.retained),
            }
          : ({ kind, value } as AgentTraceEntry);
      return { ...state, entries: { ...state.entries, [id]: entry } };
    });
  }
  delete(kind: keyof AgentTraceValues, key: string): void {
    updateState(this.#context, (state) => {
      const id = traceStateKey(kind === "anchor" ? "action" : kind, key);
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
    return Object.entries(this.#context?.get(AgentTraceContextKey)?.entries ?? {}).flatMap(
      ([key, entry]) =>
        entry.kind === (kind === "anchor" ? "action" : kind) &&
        (entry.kind !== "action" || (kind === "anchor" ? entry.retained : entry.active))
          ? [
              [JSON.parse(key)[1] as string, entry.value as AgentTraceValues[K]] as [
                string,
                AgentTraceValues[K],
              ],
            ]
          : [],
    );
  }
}

function updateState(
  context: ContextReader | undefined,
  update: (state: AgentTraceContextState) => AgentTraceContextState,
): void {
  if (context === undefined || !("set" in context) || typeof context.set !== "function") return;
  (context as ContextAccessor).set(AgentTraceContextKey, (state) =>
    update(state ?? emptyAgentTraceContextState()),
  );
}
