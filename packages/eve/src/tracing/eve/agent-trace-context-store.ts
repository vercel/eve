import type { SpanContext } from "#compiled/@opentelemetry/api/index.js";
import { contextStorage, loadContext } from "#context/container.js";
import { ContextKey, type ContextAccessor } from "#context/key.js";
import { SessionTraceSeedKey, type SessionTraceSeed } from "#context/keys.js";
import type { SessionStateMap } from "#harness/types.js";
import { getBlockingWorkflowToolRuns } from "#harness/workflow-tool-runs.js";
import { actionIdempotencyKey } from "#instrumentation/lifecycle.js";
import { createLogger } from "#internal/logging.js";
import {
  decisionToTraceContentCeiling,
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

type AgentTraceEntry =
  | { kind: "session"; value: AgentSessionTraceState }
  | { kind: "turn"; value: AgentTurnTraceState }
  | { kind: "checkpoint"; value: AgentTraceValues["checkpoint"] }
  | { kind: "action"; value: AgentActionTraceState; active: boolean; retained: boolean };

interface AgentTraceContextState {
  readonly entries: Readonly<Record<string, AgentTraceEntry>>;
}

const VALID_KINDS = new Set(["session", "turn", "checkpoint", "action"]);
const traceKey = (kind: AgentTraceEntry["kind"], key: string) => JSON.stringify([kind, key]);
const entryKind = (kind: keyof AgentTraceValues): AgentTraceEntry["kind"] =>
  kind === "anchor" ? "action" : kind;
const stateValue = <K extends AgentTraceEntry["kind"]>(
  state: AgentTraceContextState | undefined,
  kind: K,
  key: string,
): AgentTraceValues[K] | undefined =>
  state?.entries[traceKey(kind, key)]?.value as AgentTraceValues[K] | undefined;

function deserialize(data: unknown): AgentTraceContextState {
  try {
    const state = parseJsonObject(data);
    if (typeof state.entries !== "object" || state.entries === null || Array.isArray(state.entries))
      return { entries: {} };
    const entries: Record<string, AgentTraceEntry> = {};
    for (const [k, v] of Object.entries(state.entries)) {
      if (v === null || typeof v !== "object" || Array.isArray(v)) continue;
      const r = v as JsonObject;
      if (
        typeof r.kind === "string" &&
        VALID_KINDS.has(r.kind) &&
        r.value !== null &&
        typeof r.value === "object" &&
        !Array.isArray(r.value)
      )
        entries[k] = v as object as AgentTraceEntry;
    }
    return { entries };
  } catch {
    return { entries: {} };
  }
}

const AgentTraceContextKey = new ContextKey<AgentTraceContextState>(AGENT_TRACE_CONTEXT_KEY, {
  codec: { deserialize, serialize: (s) => s },
});

export const currentTraceSessionId = (runId: string): string | undefined =>
  stateValue(contextStorage.getStore()?.get(AgentTraceContextKey), "session", runId)
    ?.traceSessionId;

export const readSessionTraceDecision = (
  ctx: ContextAccessor,
  sessionId: string,
): InstrumentationDecision | undefined =>
  stateValue(ctx.get(AgentTraceContextKey), "session", sessionId)?.decision;

export function pruneAgentTraceState(
  ctx: ContextAccessor,
  sessionId: string,
  sessionState: SessionStateMap | undefined,
): void {
  try {
    const state = ctx.get(AgentTraceContextKey);
    if (state === undefined) return;
    const calls = new Set(getBlockingWorkflowToolRuns(sessionState).map((r) => r.callId));
    const entries = Object.fromEntries(
      Object.entries(state.entries).filter(
        ([, e]) =>
          e.kind !== "action" ||
          e.value.sessionId !== sessionId ||
          e.active ||
          calls.has(e.value.callId),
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
  ctx: SpanContext,
  storedDecision?: InstrumentationDecision,
): SessionTraceSeed {
  const seed = serializedContext[SessionTraceSeedKey.name] as SessionTraceSeed | undefined;
  const ts = resolveForwardedTraceSeed({
    decision: storedDecision ?? seed?.decision,
    forwardedTracePolicy: seed?.forwardedTracePolicy,
    traceFlags: ctx.traceFlags,
  })!;
  const ceiling = decisionToTraceContentCeiling(ts.decision);
  const forwarded =
    ts.forwardedTracePolicy === undefined
      ? undefined
      : ceiling === undefined
        ? ts.forwardedTracePolicy
        : { ...ts.forwardedTracePolicy, ceiling };
  return {
    ...ctx,
    traceFlags: ts.traceFlags,
    ...(ts.decision !== undefined && { decision: ts.decision }),
    ...(forwarded !== undefined && { forwardedTracePolicy: forwarded }),
  };
}

export function readTurnTraceContext(
  serializedContext: Readonly<Record<string, unknown>>,
  sessionId: string,
  turnId: string,
): SessionTraceSeed | undefined {
  const raw = serializedContext[AgentTraceContextKey.name];
  if (raw === undefined) return undefined;
  const state = deserialize(raw);
  const turn = stateValue(state, "turn", JSON.stringify([sessionId, turnId]));
  return (
    turn &&
    withTraceDecision(
      serializedContext,
      turn.context,
      stateValue(state, "session", sessionId)?.decision,
    )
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
  const state = deserialize(raw);
  const action = stateValue(state, "action", actionIdempotencyKey(sessionId, turnId, callId));
  return (
    action &&
    withTraceDecision(
      serializedContext,
      { ...action.context, isRemote: false },
      stateValue(state, "session", action.sessionId)?.decision,
    )
  );
}

const updateState = (fn: (s: AgentTraceContextState) => AgentTraceContextState) =>
  loadContext().set(AgentTraceContextKey, (s) => fn(s ?? { entries: {} }));

export class ContextAgentTraceStateStore implements AgentTraceStateStore {
  get<K extends keyof AgentTraceValues>(kind: K, key: string): AgentTraceValues[K] | undefined {
    const entry = contextStorage.getStore()?.get(AgentTraceContextKey)?.entries[
      traceKey(entryKind(kind), key)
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
      const id = traceKey(entryKind(kind), key);
      const prev = state.entries[id];
      const entry: AgentTraceEntry =
        kind === "action" || kind === "anchor"
          ? {
              kind: "action",
              value: value as AgentActionTraceState,
              active: kind === "action" || (prev?.kind === "action" && prev.active),
              retained: kind === "anchor" || (prev?.kind === "action" && prev.retained),
            }
          : ({ kind, value } as AgentTraceEntry);
      return { ...state, entries: { ...state.entries, [id]: entry } };
    });
  }
  delete(kind: keyof AgentTraceValues, key: string): void {
    updateState((state) => {
      const id = traceKey(entryKind(kind), key);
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
    fn: (value: AgentTraceValues[K]) => AgentTraceValues[K],
  ): void {
    const value = this.get(kind, key);
    if (value !== undefined) this.set(kind, key, fn(value));
  }
  entries<K extends keyof AgentTraceValues>(kind: K): [string, AgentTraceValues[K]][] {
    return Object.entries(
      contextStorage.getStore()?.get(AgentTraceContextKey)?.entries ?? {},
    ).flatMap(([k, entry]) =>
      entry.kind === entryKind(kind) &&
      (entry.kind !== "action" || (kind === "anchor" ? entry.retained : entry.active))
        ? [
            [JSON.parse(k)[1] as string, entry.value as AgentTraceValues[K]] as [
              string,
              AgentTraceValues[K],
            ],
          ]
        : [],
    );
  }
}
