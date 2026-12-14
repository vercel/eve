import type { DurableSessionState } from "#execution/durable-session-store.js";
import type { SessionStateValues } from "#execution/session/state-delta.js";
import {
  SESSION_PROJECTION_STATE_KEY,
  unpackCompactProjection,
} from "#harness/session-machine/view.js";
import { SESSION_STATE_KEYS } from "#kernel/session-state.js";
import { REACTIONS_STATE_KEY } from "#shared/continuation.js";

const REPORTED_USAGE_KEY = SESSION_STATE_KEYS.reportedSessionUsage;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function packSerializedContext(context: Record<string, unknown>): Record<string, unknown> {
  const reactions = context[REACTIONS_STATE_KEY];
  if (!isPlainRecord(reactions) || !isPlainRecord(reactions.latest)) return context;
  return {
    ...context,
    [REACTIONS_STATE_KEY]: {
      ...reactions,
      latest: JSON.stringify(reactions.latest),
    },
  };
}

export function unpackSerializedContext(context: Record<string, unknown>): Record<string, unknown> {
  const reactions = context[REACTIONS_STATE_KEY];
  if (!isPlainRecord(reactions) || typeof reactions.latest !== "string") return context;
  return {
    ...context,
    [REACTIONS_STATE_KEY]: {
      ...reactions,
      latest: JSON.parse(reactions.latest) as Record<string, number>,
    },
  };
}

export function packSessionState(state: DurableSessionState): DurableSessionState {
  const session = state.snapshot?.session;
  if (session === undefined) return state;
  const compactionPacked = isPlainRecord(session.compaction)
    ? JSON.stringify(session.compaction)
    : undefined;
  const map = session.state;
  const projPacked =
    map !== undefined && isPlainRecord(map[SESSION_PROJECTION_STATE_KEY])
      ? JSON.stringify(map[SESSION_PROJECTION_STATE_KEY])
      : undefined;
  const usagePacked =
    map !== undefined && isPlainRecord(map[REPORTED_USAGE_KEY])
      ? JSON.stringify(map[REPORTED_USAGE_KEY])
      : undefined;
  if (compactionPacked === undefined && projPacked === undefined && usagePacked === undefined) {
    return state;
  }
  const nextMap =
    projPacked === undefined && usagePacked === undefined
      ? map
      : {
          ...map,
          ...(projPacked !== undefined && { [SESSION_PROJECTION_STATE_KEY]: projPacked }),
          ...(usagePacked !== undefined && { [REPORTED_USAGE_KEY]: usagePacked }),
        };
  const nextSession = {
    ...session,
    ...(compactionPacked !== undefined && { compaction: compactionPacked as never }),
    ...(nextMap !== undefined && { state: nextMap }),
  };
  return {
    ...state,
    snapshot: { ...state.snapshot, session: nextSession },
  };
}

export function unpackSessionState(state: DurableSessionState): DurableSessionState {
  const session = state.snapshot?.session;
  if (session === undefined) return state;
  const rawCompaction = session.compaction as unknown;
  const compactionUnpacked =
    typeof rawCompaction === "string" ? JSON.parse(rawCompaction) : undefined;
  const map = session.state;
  const rawProj = map?.[SESSION_PROJECTION_STATE_KEY];
  const projUnpacked = typeof rawProj === "string" ? unpackCompactProjection(rawProj) : undefined;
  const rawUsage = map?.[REPORTED_USAGE_KEY];
  const usageUnpacked = typeof rawUsage === "string" ? JSON.parse(rawUsage) : undefined;
  if (
    compactionUnpacked === undefined &&
    projUnpacked === undefined &&
    usageUnpacked === undefined
  ) {
    return state;
  }
  const nextMap =
    projUnpacked === undefined && usageUnpacked === undefined
      ? map
      : {
          ...map,
          ...(projUnpacked !== undefined && { [SESSION_PROJECTION_STATE_KEY]: projUnpacked }),
          ...(usageUnpacked !== undefined && { [REPORTED_USAGE_KEY]: usageUnpacked }),
        };
  const nextSession = {
    ...session,
    ...(compactionUnpacked !== undefined && { compaction: compactionUnpacked }),
    ...(nextMap !== undefined && { state: nextMap }),
  };
  return {
    ...state,
    snapshot: { ...state.snapshot, session: nextSession },
  };
}

export function unpackSessionStateValues(values: SessionStateValues): SessionStateValues {
  const serializedContext = unpackSerializedContext(values.serializedContext);
  const sessionState = unpackSessionState(values.sessionState);
  if (serializedContext === values.serializedContext && sessionState === values.sessionState) {
    return values;
  }
  return { ...values, serializedContext, sessionState };
}
