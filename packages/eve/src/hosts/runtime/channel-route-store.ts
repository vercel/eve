import { seedChannelState } from "#channel/adapter.js";
import type { SessionAuthContext } from "#channel/types.js";
import { createLogger } from "#context/logging.js";
import type { SessionStorage } from "#hosts/fenced/storage.js";
import { utf8ByteLength } from "#shared/bytes.js";
import { deepEqual } from "#shared/deep-equal.js";
import { checkJsonBounds } from "#shared/json-bounds.js";

export type ChannelRouteStorage = Pick<SessionStorage, "cas" | "delete" | "get">;

export interface PersistedChannelDelivery {
  readonly deliveryId: string;
  readonly auth?: SessionAuthContext | null;
  readonly statePatch?: Readonly<Record<string, unknown>>;
}

export interface PersistedChannelTurn {
  readonly turnId: string;
  readonly auth?: SessionAuthContext | null;
  readonly state?: Readonly<Record<string, unknown>>;
}

export interface PersistedChannelRouteRecord {
  readonly v: 1;
  readonly sessionId: string;
  readonly channel: string;
  readonly sessionAuth?: SessionAuthContext | null;
  readonly sessionState?: Readonly<Record<string, unknown>>;
  readonly turns: Readonly<Record<string, PersistedChannelTurn>>;
  readonly deliveries: Readonly<Record<string, PersistedChannelDelivery>>;
  readonly consumedDeliveryIds: readonly string[];
}

export interface ChannelRouteStore {
  hasSession(sessionId: string): Promise<boolean>;
  readSessionState(sessionId: string): Promise<Record<string, unknown> | undefined>;
  readSessionAuth(sessionId: string): Promise<SessionAuthContext | null>;
  seedSession(
    sessionId: string,
    input: {
      readonly auth?: SessionAuthContext | null;
      readonly state: Record<string, unknown>;
    },
  ): Promise<void>;
  stageDelivery(
    sessionId: string,
    deliveryId: string,
    input: {
      readonly auth?: SessionAuthContext | null;
      readonly statePatch?: Record<string, unknown>;
    },
  ): Promise<boolean>;
  hasDelivery(sessionId: string, deliveryId: string): Promise<boolean>;
  unstageDelivery(sessionId: string, deliveryId: string): Promise<void>;
  bindTurnFromDelivery(input: {
    readonly adapterState: Record<string, unknown> | undefined;
    readonly deliveryId: string;
    readonly isPrefixReplay: boolean;
    readonly sessionId: string;
    readonly turnId: string;
  }): Promise<void>;
  consumeDelivery(sessionId: string, deliveryId: string): Promise<void>;
  resolveTurnContext(input: {
    readonly defaultState: Record<string, unknown> | undefined;
    readonly fallbackAdapterState: Record<string, unknown> | undefined;
    readonly progress: boolean;
    readonly sessionId: string;
    readonly turnId: string | undefined;
  }): Promise<{
    readonly auth: SessionAuthContext | null;
    readonly bound: boolean;
    readonly state: Record<string, unknown>;
  }>;
  persistTurnState(input: {
    readonly bound: boolean;
    readonly isLatestTurn: boolean;
    readonly sessionId: string;
    readonly state: Record<string, unknown>;
    readonly turnId: string | undefined;
  }): Promise<void>;
  settleTurn(input: {
    readonly isLatestTurn: boolean;
    readonly sessionId: string;
    readonly state?: Record<string, unknown>;
    readonly turnId: string;
  }): Promise<void>;
  flushLiveState(input: {
    readonly isLatestTurn: boolean;
    readonly sessionId: string;
    readonly settled: boolean;
    readonly state: Record<string, unknown>;
    readonly turnId: string | undefined;
  }): Promise<void>;
  deleteSession(sessionId: string): Promise<void>;
  evictLocal(sessionId: string): void;
}

export const CHANNEL_ROUTE_STORAGE_PREFIX = "channel:";
export const CHANNEL_ROUTE_RECORD_VERSION = 1;
export const MAX_CHANNEL_RECORD_BYTES = 512 * 1024;
export const MAX_CHANNEL_STATE_DEPTH = 32;
export const MAX_CHANNEL_STATE_NODES = 4096;
export const MAX_PERSISTED_TURNS = 32;
export const MAX_PERSISTED_DELIVERIES = 64;
export const MAX_CONSUMED_DELIVERIES = 256;

const MAX_CAS_RETRIES = 16;
const MAX_CACHED_SESSIONS = 2048;
const FORBIDDEN_KEYS: ReadonlySet<string> = new Set(["__proto__", "constructor", "prototype"]);
const ALLOWED_AUTH_KEYS: ReadonlySet<string> = new Set([
  "attributes",
  "authenticator",
  "issuer",
  "principalId",
  "principalType",
  "subject",
]);

const storeLog = createLogger("runtime.channel-route-store");

export function channelRouteStorageKey(sessionId: string, channelName: string): string {
  return `${CHANNEL_ROUTE_STORAGE_PREFIX}${sessionId}/${channelName}`;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function isSafeIdentifier(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && !FORBIDDEN_KEYS.has(value);
}

function cloneStateRecord(state: Readonly<Record<string, unknown>>): Record<string, unknown> {
  try {
    return structuredClone(state) as Record<string, unknown>;
  } catch {
    return { ...state };
  }
}

function cloneAuth(auth: SessionAuthContext | null): SessionAuthContext | null {
  if (auth === null) return null;
  const attributes: Record<string, string | readonly string[]> = {};
  for (const [key, value] of Object.entries(auth.attributes)) {
    attributes[key] = Array.isArray(value) ? [...value] : value;
  }
  return {
    attributes,
    authenticator: auth.authenticator,
    ...(auth.issuer !== undefined && { issuer: auth.issuer }),
    principalId: auth.principalId,
    principalType: auth.principalType,
    ...(auth.subject !== undefined && { subject: auth.subject }),
  };
}

function parseSessionAuth(
  raw: unknown,
): { readonly ok: true; readonly value: SessionAuthContext | null } | { readonly ok: false } {
  if (raw === null) return { ok: true, value: null };
  if (!isPlainObject(raw)) return { ok: false };
  for (const key of Object.keys(raw)) {
    if (!ALLOWED_AUTH_KEYS.has(key)) return { ok: false };
  }
  const { attributes, authenticator, issuer, principalId, principalType, subject } = raw;
  if (
    typeof authenticator !== "string" ||
    authenticator.length === 0 ||
    typeof principalId !== "string" ||
    principalId.length === 0 ||
    typeof principalType !== "string" ||
    principalType.length === 0 ||
    (issuer !== undefined && typeof issuer !== "string") ||
    (subject !== undefined && typeof subject !== "string") ||
    !isPlainObject(attributes)
  ) {
    return { ok: false };
  }
  const cleanAttributes: Record<string, string | readonly string[]> = {};
  for (const [key, value] of Object.entries(attributes)) {
    if (FORBIDDEN_KEYS.has(key)) return { ok: false };
    if (typeof value === "string") {
      cleanAttributes[key] = value;
    } else if (Array.isArray(value) && value.every((item) => typeof item === "string")) {
      cleanAttributes[key] = [...value];
    } else {
      return { ok: false };
    }
  }
  return {
    ok: true,
    value: {
      attributes: cleanAttributes,
      authenticator,
      ...(issuer !== undefined && { issuer }),
      principalId,
      principalType,
      ...(subject !== undefined && { subject }),
    },
  };
}

function toSerializableState(
  state: Readonly<Record<string, unknown>>,
): Record<string, unknown> | undefined {
  let encoded: string;
  try {
    encoded = JSON.stringify(state);
  } catch {
    return undefined;
  }
  if (typeof encoded !== "string" || utf8ByteLength(encoded) > MAX_CHANNEL_RECORD_BYTES) {
    return undefined;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(encoded);
  } catch {
    return undefined;
  }
  if (!isPlainObject(parsed)) return undefined;
  if (
    checkJsonBounds(parsed, {
      maxDepth: MAX_CHANNEL_STATE_DEPTH,
      maxNodes: MAX_CHANNEL_STATE_NODES,
    }) !== undefined
  ) {
    return undefined;
  }
  return parsed;
}

function capRecordEntries<T>(
  record: Readonly<Record<string, T>>,
  limit: number,
): Record<string, T> {
  const entries = Object.entries(record);
  if (entries.length <= limit) return { ...record };
  const kept = entries.slice(entries.length - limit);
  const out: Record<string, T> = {};
  for (const [key, value] of kept) out[key] = value;
  return out;
}

function appendBoundedUnique(
  items: readonly string[],
  value: string,
  limit: number,
): readonly string[] {
  const filtered = items.includes(value) ? items.filter((item) => item !== value) : [...items];
  filtered.push(value);
  return filtered.length > limit ? filtered.slice(filtered.length - limit) : filtered;
}

function emptyRecord(sessionId: string, channel: string): PersistedChannelRouteRecord {
  return {
    channel,
    consumedDeliveryIds: [],
    deliveries: {},
    sessionId,
    turns: {},
    v: CHANNEL_ROUTE_RECORD_VERSION,
  };
}

export function parseChannelRouteRecord(
  raw: string,
  expectedSessionId: string,
  expectedChannel: string,
): PersistedChannelRouteRecord | undefined {
  if (typeof raw !== "string" || utf8ByteLength(raw) > MAX_CHANNEL_RECORD_BYTES) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (
    checkJsonBounds(parsed, {
      maxDepth: MAX_CHANNEL_STATE_DEPTH,
      maxNodes: MAX_CHANNEL_STATE_NODES,
    }) !== undefined
  ) {
    return undefined;
  }
  if (!isPlainObject(parsed)) return undefined;
  if (parsed.v !== CHANNEL_ROUTE_RECORD_VERSION) return undefined;
  if (parsed.sessionId !== expectedSessionId || parsed.channel !== expectedChannel) {
    return undefined;
  }

  let sessionAuth: SessionAuthContext | null | undefined;
  if (parsed.sessionAuth !== undefined) {
    const authRes = parseSessionAuth(parsed.sessionAuth);
    if (!authRes.ok) return undefined;
    sessionAuth = authRes.value;
  }

  let sessionState: Record<string, unknown> | undefined;
  if (parsed.sessionState !== undefined) {
    if (!isPlainObject(parsed.sessionState)) return undefined;
    sessionState = parsed.sessionState;
  }

  if (!isPlainObject(parsed.turns)) return undefined;
  const turnEntries = Object.entries(parsed.turns);
  if (turnEntries.length > MAX_PERSISTED_TURNS) return undefined;
  const turns: Record<string, PersistedChannelTurn> = {};
  for (const [key, value] of turnEntries) {
    if (!isSafeIdentifier(key) || !isPlainObject(value) || value.turnId !== key) return undefined;
    let turnAuth: SessionAuthContext | null | undefined;
    if (value.auth !== undefined) {
      const authRes = parseSessionAuth(value.auth);
      if (!authRes.ok) return undefined;
      turnAuth = authRes.value;
    }
    let turnState: Record<string, unknown> | undefined;
    if (value.state !== undefined) {
      if (!isPlainObject(value.state)) return undefined;
      turnState = value.state;
    }
    turns[key] = {
      ...(turnAuth !== undefined && { auth: turnAuth }),
      ...(turnState !== undefined && { state: turnState }),
      turnId: key,
    };
  }

  if (!isPlainObject(parsed.deliveries)) return undefined;
  const deliveryEntries = Object.entries(parsed.deliveries);
  if (deliveryEntries.length > MAX_PERSISTED_DELIVERIES) return undefined;
  const deliveries: Record<string, PersistedChannelDelivery> = {};
  for (const [key, value] of deliveryEntries) {
    if (!isSafeIdentifier(key) || !isPlainObject(value) || value.deliveryId !== key) {
      return undefined;
    }
    let deliveryAuth: SessionAuthContext | null | undefined;
    if (value.auth !== undefined) {
      const authRes = parseSessionAuth(value.auth);
      if (!authRes.ok) return undefined;
      deliveryAuth = authRes.value;
    }
    let statePatch: Record<string, unknown> | undefined;
    if (value.statePatch !== undefined) {
      if (!isPlainObject(value.statePatch)) return undefined;
      statePatch = value.statePatch;
    }
    deliveries[key] = {
      ...(deliveryAuth !== undefined && { auth: deliveryAuth }),
      deliveryId: key,
      ...(statePatch !== undefined && { statePatch }),
    };
  }

  if (
    !Array.isArray(parsed.consumedDeliveryIds) ||
    parsed.consumedDeliveryIds.length > MAX_CONSUMED_DELIVERIES
  ) {
    return undefined;
  }
  const consumedDeliveryIds: string[] = [];
  for (const item of parsed.consumedDeliveryIds) {
    if (!isSafeIdentifier(item)) return undefined;
    consumedDeliveryIds.push(item);
  }

  return {
    channel: expectedChannel,
    consumedDeliveryIds,
    deliveries,
    ...(sessionAuth !== undefined && { sessionAuth }),
    ...(sessionState !== undefined && { sessionState }),
    sessionId: expectedSessionId,
    turns,
    v: CHANNEL_ROUTE_RECORD_VERSION,
  };
}

function serializeRecord(record: PersistedChannelRouteRecord): string | undefined {
  let encoded: string;
  try {
    encoded = JSON.stringify(record);
  } catch {
    return undefined;
  }
  if (utf8ByteLength(encoded) > MAX_CHANNEL_RECORD_BYTES) return undefined;
  return encoded;
}

interface LiveStateSlot {
  state: Record<string, unknown>;
  snapshot: Record<string, unknown>;
}

interface CachedSession {
  version: string | null;
  record: PersistedChannelRouteRecord | undefined;
  liveSession: LiveStateSlot | undefined;
  readonly liveTurns: Map<string, LiveStateSlot>;
}

function setBounded<K, V>(map: Map<K, V>, key: K, value: V, limit: number): void {
  map.delete(key);
  map.set(key, value);
  if (map.size > limit) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
}

export function createChannelRouteStore(
  storage: ChannelRouteStorage,
  channelName: string,
): ChannelRouteStore {
  const cache = new Map<string, CachedSession>();

  const emptyCached = (version: string | null): CachedSession => ({
    liveSession: undefined,
    liveTurns: new Map(),
    record: undefined,
    version,
  });

  const hydrateCached = (
    prev: CachedSession | undefined,
    version: string,
    record: PersistedChannelRouteRecord,
  ): CachedSession => {
    let liveSession: LiveStateSlot | undefined;
    if (record.sessionState !== undefined) {
      if (
        prev?.liveSession !== undefined &&
        deepEqual(prev.liveSession.snapshot, record.sessionState) &&
        deepEqual(prev.liveSession.state, prev.liveSession.snapshot)
      ) {
        liveSession = prev.liveSession;
      } else {
        liveSession = {
          snapshot: cloneStateRecord(record.sessionState),
          state: cloneStateRecord(record.sessionState),
        };
      }
    }

    const liveTurns = new Map<string, LiveStateSlot>();
    for (const [turnId, turn] of Object.entries(record.turns)) {
      if (turn.state === undefined) continue;
      const existing = prev?.liveTurns.get(turnId);
      if (
        existing !== undefined &&
        deepEqual(existing.snapshot, turn.state) &&
        deepEqual(existing.state, existing.snapshot)
      ) {
        liveTurns.set(turnId, existing);
      } else {
        liveTurns.set(turnId, {
          snapshot: cloneStateRecord(turn.state),
          state: cloneStateRecord(turn.state),
        });
      }
    }

    return {
      liveSession,
      liveTurns,
      record,
      version,
    };
  };

  const loadSession = async (
    sessionId: string,
    options?: { readonly skipStorageRead?: boolean },
  ): Promise<CachedSession> => {
    const existing = cache.get(sessionId);
    if (options?.skipStorageRead === true && existing !== undefined) {
      return existing;
    }
    const key = channelRouteStorageKey(sessionId, channelName);
    let entry: Awaited<ReturnType<ChannelRouteStorage["get"]>>;
    try {
      entry = await storage.get(key);
    } catch {
      storeLog.warn("failed to read channel route state; failing closed", {
        channel: channelName,
        sessionId,
      });
      cache.delete(sessionId);
      return emptyCached(null);
    }
    if (entry === undefined) {
      if (existing !== undefined && existing.version === null && existing.record === undefined) {
        return existing;
      }
      const next = emptyCached(null);
      setBounded(cache, sessionId, next, MAX_CACHED_SESSIONS);
      return next;
    }
    if (existing !== undefined && existing.version === entry.version) {
      return existing;
    }
    const parsed = parseChannelRouteRecord(entry.value, sessionId, channelName);
    if (parsed === undefined) {
      storeLog.warn("rejected invalid persisted channel route state; failing closed", {
        channel: channelName,
        sessionId,
      });
      const failed = emptyCached(entry.version);
      setBounded(cache, sessionId, failed, MAX_CACHED_SESSIONS);
      return failed;
    }
    const next = hydrateCached(existing, entry.version, parsed);
    setBounded(cache, sessionId, next, MAX_CACHED_SESSIONS);
    return next;
  };

  const mutateSession = async <T>(
    sessionId: string,
    mutator: (current: PersistedChannelRouteRecord) => {
      readonly changed: boolean;
      readonly next: PersistedChannelRouteRecord;
      readonly result: T;
    },
    afterWrite?: (cached: CachedSession, written: PersistedChannelRouteRecord) => void,
  ): Promise<T | undefined> => {
    const key = channelRouteStorageKey(sessionId, channelName);
    for (let attempt = 0; attempt < MAX_CAS_RETRIES; attempt += 1) {
      let entry: Awaited<ReturnType<ChannelRouteStorage["get"]>>;
      try {
        entry = await storage.get(key);
      } catch {
        storeLog.warn("failed to read channel route state before CAS; skipping write", {
          channel: channelName,
          sessionId,
        });
        cache.delete(sessionId);
        return undefined;
      }
      const existingRecord =
        entry === undefined
          ? undefined
          : parseChannelRouteRecord(entry.value, sessionId, channelName);
      if (entry !== undefined && existingRecord === undefined) {
        storeLog.warn("replacing invalid persisted channel route state from clean baseline", {
          channel: channelName,
          sessionId,
        });
      }
      const base = existingRecord ?? emptyRecord(sessionId, channelName);
      const planned = mutator(base);
      if (!planned.changed) {
        if (entry !== undefined && existingRecord !== undefined) {
          const prev = cache.get(sessionId);
          if (prev === undefined || prev.version !== entry.version) {
            setBounded(
              cache,
              sessionId,
              hydrateCached(prev, entry.version, existingRecord),
              MAX_CACHED_SESSIONS,
            );
          }
        }
        return planned.result;
      }
      const encoded = serializeRecord(planned.next);
      if (encoded === undefined) {
        storeLog.warn("channel route state exceeded serialization limits; skipping write", {
          channel: channelName,
          sessionId,
        });
        return undefined;
      }
      let casResult: Awaited<ReturnType<ChannelRouteStorage["cas"]>>;
      try {
        casResult = await storage.cas(key, entry?.version ?? null, encoded);
      } catch {
        storeLog.warn("failed to write channel route state", {
          channel: channelName,
          sessionId,
        });
        return undefined;
      }
      if (casResult.ok) {
        const prev = cache.get(sessionId);
        const nextCached = hydrateCached(prev, casResult.version, planned.next);
        afterWrite?.(nextCached, planned.next);
        setBounded(cache, sessionId, nextCached, MAX_CACHED_SESSIONS);
        return planned.result;
      }
    }
    storeLog.warn("exhausted CAS retries persisting channel route state", {
      channel: channelName,
      sessionId,
    });
    return undefined;
  };

  return {
    async bindTurnFromDelivery({ adapterState, deliveryId, isPrefixReplay, sessionId, turnId }) {
      if (!isSafeIdentifier(turnId) || !isSafeIdentifier(deliveryId)) return;
      const loaded = await loadSession(sessionId);
      const loadedRecord = loaded.record;
      if (loadedRecord === undefined || !Object.hasOwn(loadedRecord.deliveries, deliveryId)) {
        return;
      }
      await mutateSession(sessionId, (current) => {
        const hasDelivery = Object.hasOwn(current.deliveries, deliveryId);
        const alreadyBound = Object.hasOwn(current.turns, turnId);
        if (!hasDelivery) {
          return { changed: false, next: current, result: undefined };
        }
        const staged = current.deliveries[deliveryId]!;
        const nextDeliveries: Record<string, PersistedChannelDelivery> = {};
        for (const [k, v] of Object.entries(current.deliveries)) {
          if (k !== deliveryId) nextDeliveries[k] = v;
        }
        const nextConsumed = appendBoundedUnique(
          current.consumedDeliveryIds,
          deliveryId,
          MAX_CONSUMED_DELIVERIES,
        );
        if (alreadyBound) {
          return {
            changed: true,
            next: {
              ...current,
              consumedDeliveryIds: nextConsumed,
              deliveries: nextDeliveries,
            },
            result: undefined,
          };
        }
        const baseState =
          current.sessionState !== undefined
            ? cloneStateRecord(current.sessionState)
            : seedChannelState(adapterState, undefined);
        const mergedOwnerState =
          staged.statePatch !== undefined
            ? { ...baseState, ...cloneStateRecord(staged.statePatch) }
            : baseState;
        const serializableOwnerState = toSerializableState(mergedOwnerState) ?? {};
        const turnEntry: PersistedChannelTurn = {
          ...(staged.auth !== undefined && { auth: staged.auth }),
          state: serializableOwnerState,
          turnId,
        };
        const nextTurns = capRecordEntries(
          { ...current.turns, [turnId]: turnEntry },
          MAX_PERSISTED_TURNS,
        );
        const shouldPromoteState = !isPrefixReplay || current.sessionState === undefined;
        const shouldPromoteAuth =
          staged.auth !== undefined && (!isPrefixReplay || current.sessionAuth === undefined);
        return {
          changed: true,
          next: {
            ...current,
            consumedDeliveryIds: nextConsumed,
            deliveries: nextDeliveries,
            ...(shouldPromoteAuth && { sessionAuth: staged.auth }),
            ...(shouldPromoteState && { sessionState: serializableOwnerState }),
            turns: nextTurns,
          },
          result: undefined,
        };
      });
    },

    async consumeDelivery(sessionId, deliveryId) {
      if (!isSafeIdentifier(deliveryId)) return;
      const loaded = await loadSession(sessionId);
      if (
        loaded.record === undefined ||
        (!Object.hasOwn(loaded.record.deliveries, deliveryId) &&
          loaded.record.consumedDeliveryIds.includes(deliveryId))
      ) {
        return;
      }
      await mutateSession(sessionId, (current) => {
        const hadDelivery = Object.hasOwn(current.deliveries, deliveryId);
        const alreadyConsumed = current.consumedDeliveryIds.includes(deliveryId);
        if (!hadDelivery && alreadyConsumed) {
          return { changed: false, next: current, result: undefined };
        }
        const nextDeliveries: Record<string, PersistedChannelDelivery> = {};
        for (const [k, v] of Object.entries(current.deliveries)) {
          if (k !== deliveryId) nextDeliveries[k] = v;
        }
        return {
          changed: true,
          next: {
            ...current,
            consumedDeliveryIds: appendBoundedUnique(
              current.consumedDeliveryIds,
              deliveryId,
              MAX_CONSUMED_DELIVERIES,
            ),
            deliveries: nextDeliveries,
          },
          result: undefined,
        };
      });
    },

    async deleteSession(sessionId) {
      cache.delete(sessionId);
      await storage.delete(channelRouteStorageKey(sessionId, channelName)).catch(() => undefined);
    },

    evictLocal(sessionId) {
      cache.delete(sessionId);
    },

    async flushLiveState({ isLatestTurn, sessionId, settled, state, turnId }) {
      if (settled) {
        if (!isLatestTurn) return;
        await this.persistTurnState({
          bound: true,
          isLatestTurn: true,
          sessionId,
          state,
          turnId: undefined,
        });
        return;
      }
      await this.persistTurnState({
        bound: true,
        isLatestTurn,
        sessionId,
        state,
        turnId,
      });
    },

    async hasDelivery(sessionId, deliveryId) {
      if (!isSafeIdentifier(deliveryId)) return false;
      const loaded = await loadSession(sessionId);
      if (loaded.record === undefined) return false;
      return (
        Object.hasOwn(loaded.record.deliveries, deliveryId) ||
        loaded.record.consumedDeliveryIds.includes(deliveryId)
      );
    },

    async persistTurnState({ bound, isLatestTurn, sessionId, state, turnId }) {
      if (!bound) return;
      if (turnId !== undefined && !isSafeIdentifier(turnId)) return;
      const cached = cache.get(sessionId);
      const isLiveMatch = (candidate: Record<string, unknown>): boolean => {
        if (turnId !== undefined) {
          const liveTurn = cached?.liveTurns.get(turnId);
          return (
            liveTurn !== undefined &&
            deepEqual(liveTurn.snapshot, candidate) &&
            (!isLatestTurn ||
              (cached?.liveSession !== undefined &&
                deepEqual(cached.liveSession.snapshot, candidate)))
          );
        }
        return (
          cached?.liveSession !== undefined && deepEqual(cached.liveSession.snapshot, candidate)
        );
      };
      if (isLiveMatch(state)) {
        return;
      }
      const nextState = toSerializableState(state);
      if (nextState === undefined) {
        storeLog.warn("channel route state is not serializable; skipping persistence", {
          channel: channelName,
          sessionId,
        });
        return;
      }
      if (isLiveMatch(nextState)) {
        return;
      }
      await mutateSession(
        sessionId,
        (current) => {
          if (turnId !== undefined) {
            const existingTurn = Object.hasOwn(current.turns, turnId)
              ? current.turns[turnId]
              : undefined;
            if (existingTurn === undefined) {
              return { changed: false, next: current, result: undefined };
            }
            const turnUnchanged =
              existingTurn.state !== undefined && deepEqual(existingTurn.state, nextState);
            const sessionUnchanged =
              !isLatestTurn ||
              (current.sessionState !== undefined && deepEqual(current.sessionState, nextState));
            if (turnUnchanged && sessionUnchanged) {
              return { changed: false, next: current, result: undefined };
            }
            return {
              changed: true,
              next: {
                ...current,
                ...(isLatestTurn && { sessionState: nextState }),
                turns: {
                  ...current.turns,
                  [turnId]: { ...existingTurn, state: nextState },
                },
              },
              result: undefined,
            };
          }
          if (current.sessionState !== undefined && deepEqual(current.sessionState, nextState)) {
            return { changed: false, next: current, result: undefined };
          }
          return {
            changed: true,
            next: { ...current, sessionState: nextState },
            result: undefined,
          };
        },
        (nextCached) => {
          const snapshot = cloneStateRecord(nextState);
          if (turnId !== undefined && Object.hasOwn(nextCached.record?.turns ?? {}, turnId)) {
            nextCached.liveTurns.set(turnId, { snapshot, state });
          }
          if (turnId === undefined) {
            nextCached.liveSession = { snapshot, state };
          } else if (isLatestTurn) {
            nextCached.liveSession = {
              snapshot: cloneStateRecord(nextState),
              state: cloneStateRecord(nextState),
            };
          }
        },
      );
    },

    async hasSession(sessionId) {
      return (await loadSession(sessionId)).record !== undefined;
    },

    async readSessionAuth(sessionId) {
      const loaded = await loadSession(sessionId);
      return cloneAuth(loaded.record?.sessionAuth ?? null);
    },

    async readSessionState(sessionId) {
      const loaded = await loadSession(sessionId);
      if (loaded.record?.sessionState === undefined) return undefined;
      return cloneStateRecord(loaded.record.sessionState);
    },

    async resolveTurnContext({ defaultState, fallbackAdapterState, progress, sessionId, turnId }) {
      const loaded = await loadSession(sessionId, { skipStorageRead: progress });
      if (turnId !== undefined && turnId.length > 0) {
        if (FORBIDDEN_KEYS.has(turnId)) {
          return {
            auth: null,
            bound: false,
            state: seedChannelState(defaultState, undefined),
          };
        }
        const persistedTurn =
          loaded.record !== undefined && Object.hasOwn(loaded.record.turns, turnId)
            ? loaded.record.turns[turnId]
            : undefined;
        if (persistedTurn === undefined) {
          return {
            auth: null,
            bound: false,
            state: seedChannelState(defaultState, undefined),
          };
        }
        let slot = loaded.liveTurns.get(turnId);
        if (slot === undefined) {
          const hydrated =
            persistedTurn.state !== undefined
              ? cloneStateRecord(persistedTurn.state)
              : seedChannelState(defaultState, undefined);
          slot = { snapshot: cloneStateRecord(hydrated), state: hydrated };
          loaded.liveTurns.set(turnId, slot);
        }
        return {
          auth: cloneAuth(persistedTurn.auth ?? null),
          bound: true,
          state: slot.state,
        };
      }

      if (loaded.liveSession === undefined) {
        const hydrated =
          loaded.record?.sessionState !== undefined
            ? cloneStateRecord(loaded.record.sessionState)
            : seedChannelState(fallbackAdapterState, undefined);
        loaded.liveSession = { snapshot: cloneStateRecord(hydrated), state: hydrated };
      }
      return {
        auth: cloneAuth(loaded.record?.sessionAuth ?? null),
        bound: true,
        state: loaded.liveSession.state,
      };
    },

    async seedSession(sessionId, input) {
      const parsedAuth = input.auth === undefined ? undefined : parseSessionAuth(input.auth);
      if (parsedAuth !== undefined && !parsedAuth.ok) return;
      const nextState = toSerializableState(input.state);
      if (nextState === undefined) return;
      await mutateSession(sessionId, (current) => {
        const writeAuth = parsedAuth !== undefined && current.sessionAuth === undefined;
        const writeState = current.sessionState === undefined;
        if (!writeAuth && !writeState) {
          return { changed: false, next: current, result: undefined };
        }
        return {
          changed: true,
          next: {
            ...current,
            ...(writeAuth && { sessionAuth: parsedAuth.value }),
            ...(writeState && { sessionState: nextState }),
          },
          result: undefined,
        };
      });
    },

    async settleTurn({ isLatestTurn, sessionId, state, turnId }) {
      if (!isSafeIdentifier(turnId)) return;
      const nextState = state !== undefined ? toSerializableState(state) : undefined;
      const loaded = await loadSession(sessionId);
      if (
        loaded.record === undefined ||
        (!Object.hasOwn(loaded.record.turns, turnId) &&
          (!isLatestTurn ||
            nextState === undefined ||
            deepEqual(loaded.record.sessionState, nextState)))
      ) {
        loaded.liveTurns.delete(turnId);
        return;
      }
      await mutateSession(sessionId, (current) => {
        const existingTurn = Object.hasOwn(current.turns, turnId)
          ? current.turns[turnId]
          : undefined;
        const promotedState = isLatestTurn
          ? (nextState ?? existingTurn?.state ?? current.sessionState)
          : current.sessionState;
        const promotedAuth =
          isLatestTurn && existingTurn?.auth !== undefined
            ? existingTurn.auth
            : current.sessionAuth;
        const hadTurn = existingTurn !== undefined;
        const stateChanged =
          promotedState !== undefined &&
          (current.sessionState === undefined || !deepEqual(current.sessionState, promotedState));
        const authChanged =
          promotedAuth !== undefined &&
          (current.sessionAuth === undefined || !deepEqual(current.sessionAuth, promotedAuth));
        if (!hadTurn && !stateChanged && !authChanged) {
          return { changed: false, next: current, result: undefined };
        }
        const nextTurns: Record<string, PersistedChannelTurn> = {};
        for (const [k, v] of Object.entries(current.turns)) {
          if (k !== turnId) nextTurns[k] = v;
        }
        return {
          changed: true,
          next: {
            ...current,
            ...(promotedAuth !== undefined && { sessionAuth: promotedAuth }),
            ...(promotedState !== undefined && { sessionState: promotedState }),
            turns: nextTurns,
          },
          result: undefined,
        };
      });
    },

    async stageDelivery(sessionId, deliveryId, input) {
      if (!isSafeIdentifier(deliveryId)) return false;
      const parsedAuth = input.auth === undefined ? undefined : parseSessionAuth(input.auth);
      if (parsedAuth !== undefined && !parsedAuth.ok) return false;
      const serializablePatch =
        input.statePatch === undefined ? undefined : toSerializableState(input.statePatch);
      if (input.statePatch !== undefined && serializablePatch === undefined) return false;
      const staged = await mutateSession(sessionId, (current) => {
        if (
          Object.hasOwn(current.deliveries, deliveryId) ||
          current.consumedDeliveryIds.includes(deliveryId)
        ) {
          return { changed: false, next: current, result: false };
        }
        const entry: PersistedChannelDelivery = {
          ...(parsedAuth !== undefined && { auth: parsedAuth.value }),
          deliveryId,
          ...(serializablePatch !== undefined && { statePatch: serializablePatch }),
        };
        return {
          changed: true,
          next: {
            ...current,
            deliveries: capRecordEntries(
              { ...current.deliveries, [deliveryId]: entry },
              MAX_PERSISTED_DELIVERIES,
            ),
          },
          result: true,
        };
      });
      return staged === true;
    },

    async unstageDelivery(sessionId, deliveryId) {
      if (!isSafeIdentifier(deliveryId)) return;
      await mutateSession(sessionId, (current) => {
        if (!Object.hasOwn(current.deliveries, deliveryId)) {
          return { changed: false, next: current, result: undefined };
        }
        const nextDeliveries: Record<string, PersistedChannelDelivery> = {};
        for (const [k, v] of Object.entries(current.deliveries)) {
          if (k !== deliveryId) nextDeliveries[k] = v;
        }
        return {
          changed: true,
          next: {
            ...current,
            deliveries: nextDeliveries,
          },
          result: undefined,
        };
      });
    },
  };
}
