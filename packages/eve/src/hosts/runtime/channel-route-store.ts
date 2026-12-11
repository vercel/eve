import { seedChannelState } from "#channel/adapter.js";
import type { SessionAuthContext } from "#channel/types.js";
import { createLogger } from "#context/logging.js";
import type { SessionStorage } from "#hosts/fenced/storage.js";
import { utf8ByteLength } from "#shared/bytes.js";
import { deepEqual } from "#shared/deep-equal.js";
import { isPlainRecord } from "#shared/guards.js";
import { checkJsonBounds } from "#shared/json-bounds.js";

type ChannelRouteStorage = Pick<SessionStorage, "cas" | "delete" | "get">;

interface PersistedChannelDelivery {
  readonly deliveryId: string;
  readonly auth?: SessionAuthContext | null;
  readonly statePatch?: Readonly<Record<string, unknown>>;
}

interface PersistedChannelTurn {
  readonly turnId: string;
  readonly auth?: SessionAuthContext | null;
  readonly state?: Readonly<Record<string, unknown>>;
}

interface PersistedChannelRouteRecord {
  readonly v: 1;
  readonly sessionId: string;
  readonly channel: string;
  readonly latestTurnId?: string;
  readonly latestTurnLine?: number;
  readonly sessionAuth?: SessionAuthContext | null;
  readonly sessionState?: Readonly<Record<string, unknown>>;
  readonly turns: Readonly<Record<string, PersistedChannelTurn>>;
  readonly deliveries: Readonly<Record<string, PersistedChannelDelivery>>;
  readonly consumedDeliveryIds: readonly string[];
}

export type PrefixReconcileAction =
  | {
      readonly deliveryId: string;
      readonly kind: "bind";
      readonly turnId: string;
      readonly turnLine?: number;
    }
  | { readonly deliveryId: string; readonly kind: "consume" }
  | { readonly kind: "settle"; readonly turnId: string };

export const CHANNEL_ROUTE_RECORD_VERSION = 1;
export const MAX_CHANNEL_RECORD_BYTES = 512 * 1024;
export const MAX_CHANNEL_STATE_DEPTH = 32;
export const MAX_CHANNEL_STATE_NODES = 4096;
export const MAX_PERSISTED_TURNS = 32;
export const MAX_PERSISTED_DELIVERIES = 64;
export const MAX_CONSUMED_DELIVERIES = 256;

const CHANNEL_ROUTE_STORAGE_PREFIX = "channel:";
const STATE_BOUNDS = {
  maxDepth: MAX_CHANNEL_STATE_DEPTH,
  maxNodes: MAX_CHANNEL_STATE_NODES,
} as const;
const RECORD_BOUNDS = {
  maxDepth: MAX_CHANNEL_STATE_DEPTH + 4,
  maxNodes: 65_536,
} as const;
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

function isSafeIdentifier(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && !FORBIDDEN_KEYS.has(value);
}

export function cloneStateRecord(
  state: Readonly<Record<string, unknown>>,
): Record<string, unknown> {
  try {
    return structuredClone(state) as Record<string, unknown>;
  } catch {
    return { ...state };
  }
}

export function setBounded<K, V>(map: Map<K, V>, key: K, value: V, limit: number): void {
  map.delete(key);
  map.set(key, value);
  if (map.size > limit) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
}

function cloneAuth(auth: SessionAuthContext | null): SessionAuthContext | null {
  return auth === null ? null : structuredClone(auth);
}

function omitKey<T>(record: Readonly<Record<string, T>>, omitted: string): Record<string, T> {
  const out: Record<string, T> = {};
  for (const [k, v] of Object.entries(record)) {
    if (k !== omitted) out[k] = v;
  }
  return out;
}

function parseSessionAuth(raw: unknown): SessionAuthContext | null | undefined {
  if (raw === null) return null;
  if (!isPlainRecord(raw)) return undefined;
  for (const key of Object.keys(raw)) {
    if (!ALLOWED_AUTH_KEYS.has(key)) return undefined;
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
    !isPlainRecord(attributes)
  ) {
    return undefined;
  }
  const cleanAttributes: Record<string, string | readonly string[]> = {};
  for (const [key, value] of Object.entries(attributes)) {
    if (FORBIDDEN_KEYS.has(key)) return undefined;
    if (typeof value === "string") {
      cleanAttributes[key] = value;
    } else if (Array.isArray(value) && value.every((item) => typeof item === "string")) {
      cleanAttributes[key] = [...value];
    } else {
      return undefined;
    }
  }
  return {
    attributes: cleanAttributes,
    authenticator,
    ...(issuer !== undefined && { issuer }),
    principalId,
    principalType,
    ...(subject !== undefined && { subject }),
  };
}

function parseStateRecord(raw: unknown): Record<string, unknown> | undefined {
  if (!isPlainRecord(raw) || checkJsonBounds(raw, STATE_BOUNDS) !== undefined) return undefined;
  return raw;
}

function toSerializableState(
  state: Readonly<Record<string, unknown>>,
): Record<string, unknown> | undefined {
  try {
    const encoded = JSON.stringify(state);
    if (typeof encoded !== "string" || utf8ByteLength(encoded) > MAX_CHANNEL_RECORD_BYTES) {
      return undefined;
    }
    return parseStateRecord(JSON.parse(encoded));
  } catch {
    return undefined;
  }
}

function capRecordEntries<T>(
  record: Readonly<Record<string, T>>,
  limit: number,
): Record<string, T> {
  const entries = Object.entries(record);
  if (entries.length <= limit) return { ...record };
  const out: Record<string, T> = {};
  for (const [key, value] of entries.slice(entries.length - limit)) out[key] = value;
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

function parseBoundedMap<T>(
  raw: unknown,
  limit: number,
  parseEntry: (key: string, value: Record<string, unknown>) => T | undefined,
): Record<string, T> | undefined {
  if (!isPlainRecord(raw)) return undefined;
  const entries = Object.entries(raw);
  if (entries.length > limit) return undefined;
  const out: Record<string, T> = {};
  for (const [key, value] of entries) {
    if (!isSafeIdentifier(key) || !isPlainRecord(value)) return undefined;
    const parsed = parseEntry(key, value);
    if (parsed === undefined) return undefined;
    out[key] = parsed;
  }
  return out;
}

type InspectResult =
  | { readonly kind: "ok"; readonly record: PersistedChannelRouteRecord }
  | { readonly kind: "future-version" }
  | { readonly kind: "invalid" };

function inspectChannelRouteRecord(
  raw: string,
  expectedSessionId: string,
  expectedChannel: string,
): InspectResult {
  if (typeof raw !== "string" || utf8ByteLength(raw) > MAX_CHANNEL_RECORD_BYTES) {
    return { kind: "invalid" };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { kind: "invalid" };
  }
  if (!isPlainRecord(parsed)) {
    return { kind: "invalid" };
  }
  if (typeof parsed.v === "number" && parsed.v > CHANNEL_ROUTE_RECORD_VERSION) {
    return { kind: "future-version" };
  }
  if (checkJsonBounds(parsed, RECORD_BOUNDS) !== undefined) {
    return { kind: "invalid" };
  }
  if (
    parsed.v !== CHANNEL_ROUTE_RECORD_VERSION ||
    parsed.sessionId !== expectedSessionId ||
    parsed.channel !== expectedChannel
  ) {
    return { kind: "invalid" };
  }

  let latestTurnId: string | undefined;
  if (parsed.latestTurnId !== undefined) {
    if (!isSafeIdentifier(parsed.latestTurnId)) return { kind: "invalid" };
    latestTurnId = parsed.latestTurnId;
  }

  let latestTurnLine: number | undefined;
  if (parsed.latestTurnLine !== undefined) {
    if (
      typeof parsed.latestTurnLine !== "number" ||
      !Number.isSafeInteger(parsed.latestTurnLine) ||
      parsed.latestTurnLine < 0
    ) {
      return { kind: "invalid" };
    }
    latestTurnLine = parsed.latestTurnLine;
  }

  const sessionAuth =
    parsed.sessionAuth === undefined ? undefined : parseSessionAuth(parsed.sessionAuth);
  if (parsed.sessionAuth !== undefined && sessionAuth === undefined) return { kind: "invalid" };

  const sessionState =
    parsed.sessionState === undefined ? undefined : parseStateRecord(parsed.sessionState);
  if (parsed.sessionState !== undefined && sessionState === undefined) return { kind: "invalid" };

  const turns = parseBoundedMap<PersistedChannelTurn>(
    parsed.turns,
    MAX_PERSISTED_TURNS,
    (key, value) => {
      if (value.turnId !== key) return undefined;
      const auth = value.auth === undefined ? undefined : parseSessionAuth(value.auth);
      if (value.auth !== undefined && auth === undefined) return undefined;
      const state = value.state === undefined ? undefined : parseStateRecord(value.state);
      if (value.state !== undefined && state === undefined) return undefined;
      return {
        ...(auth !== undefined && { auth }),
        ...(state !== undefined && { state }),
        turnId: key,
      };
    },
  );
  if (turns === undefined) return { kind: "invalid" };

  const deliveries = parseBoundedMap<PersistedChannelDelivery>(
    parsed.deliveries,
    MAX_PERSISTED_DELIVERIES,
    (key, value) => {
      if (value.deliveryId !== key) return undefined;
      const auth = value.auth === undefined ? undefined : parseSessionAuth(value.auth);
      if (value.auth !== undefined && auth === undefined) return undefined;
      const statePatch =
        value.statePatch === undefined ? undefined : parseStateRecord(value.statePatch);
      if (value.statePatch !== undefined && statePatch === undefined) return undefined;
      return {
        ...(auth !== undefined && { auth }),
        deliveryId: key,
        ...(statePatch !== undefined && { statePatch }),
      };
    },
  );
  if (deliveries === undefined) return { kind: "invalid" };

  if (
    !Array.isArray(parsed.consumedDeliveryIds) ||
    parsed.consumedDeliveryIds.length > MAX_CONSUMED_DELIVERIES
  ) {
    return { kind: "invalid" };
  }
  const consumedDeliveryIds: string[] = [];
  for (const item of parsed.consumedDeliveryIds) {
    if (!isSafeIdentifier(item)) return { kind: "invalid" };
    consumedDeliveryIds.push(item);
  }

  return {
    kind: "ok",
    record: {
      channel: expectedChannel,
      consumedDeliveryIds,
      deliveries,
      ...(latestTurnId !== undefined && { latestTurnId }),
      ...(latestTurnLine !== undefined && { latestTurnLine }),
      ...(sessionAuth !== undefined && { sessionAuth }),
      ...(sessionState !== undefined && { sessionState }),
      sessionId: expectedSessionId,
      turns,
      v: CHANNEL_ROUTE_RECORD_VERSION,
    },
  };
}

export function parseChannelRouteRecord(
  raw: string,
  expectedSessionId: string,
  expectedChannel: string,
): PersistedChannelRouteRecord | undefined {
  const inspected = inspectChannelRouteRecord(raw, expectedSessionId, expectedChannel);
  return inspected.kind === "ok" ? inspected.record : undefined;
}

function serializeRecord(record: PersistedChannelRouteRecord): string | undefined {
  if (checkJsonBounds(record, RECORD_BOUNDS) !== undefined) return undefined;
  try {
    const encoded = JSON.stringify(record);
    return utf8ByteLength(encoded) > MAX_CHANNEL_RECORD_BYTES ? undefined : encoded;
  } catch {
    return undefined;
  }
}

function applyBindTurn(
  current: PersistedChannelRouteRecord,
  adapterState: Record<string, unknown> | undefined,
  deliveryId: string,
  turnId: string,
  isPrefixReplay: boolean,
  promoteSession: boolean,
  turnLine?: number,
): PersistedChannelRouteRecord | undefined {
  if (!Object.hasOwn(current.deliveries, deliveryId)) return undefined;
  const staged = current.deliveries[deliveryId]!;
  const nextDeliveries = omitKey(current.deliveries, deliveryId);
  const nextConsumed = appendBoundedUnique(
    current.consumedDeliveryIds,
    deliveryId,
    MAX_CONSUMED_DELIVERIES,
  );
  if (Object.hasOwn(current.turns, turnId)) {
    return { ...current, consumedDeliveryIds: nextConsumed, deliveries: nextDeliveries };
  }
  const baseState =
    current.sessionState !== undefined
      ? cloneStateRecord(current.sessionState)
      : seedChannelState(adapterState, undefined);
  const merged =
    staged.statePatch !== undefined
      ? { ...baseState, ...cloneStateRecord(staged.statePatch) }
      : baseState;
  const validated = toSerializableState(merged);
  if (validated === undefined) {
    storeLog.warn("merged channel route turn state exceeded limits; preserving prior state", {
      channel: current.channel,
      sessionId: current.sessionId,
    });
  }
  const ownerState = validated ?? current.sessionState;
  const turnEntry: PersistedChannelTurn = {
    ...(staged.auth !== undefined && { auth: staged.auth }),
    ...(ownerState !== undefined && { state: ownerState }),
    turnId,
  };
  const shouldPromoteLatest =
    turnLine !== undefined
      ? current.latestTurnLine === undefined || turnLine >= current.latestTurnLine
      : !isPrefixReplay || (promoteSession && current.latestTurnId === undefined);
  const shouldPromoteState =
    ownerState !== undefined && (shouldPromoteLatest || current.sessionState === undefined);
  const shouldPromoteAuth =
    staged.auth !== undefined && (shouldPromoteLatest || current.sessionAuth === undefined);
  return {
    ...current,
    consumedDeliveryIds: nextConsumed,
    deliveries: nextDeliveries,
    ...(shouldPromoteLatest && {
      latestTurnId: turnId,
      ...(turnLine !== undefined && { latestTurnLine: turnLine }),
    }),
    ...(shouldPromoteAuth && { sessionAuth: staged.auth }),
    ...(shouldPromoteState && { sessionState: ownerState }),
    turns: capRecordEntries({ ...current.turns, [turnId]: turnEntry }, MAX_PERSISTED_TURNS),
  };
}

function applyConsumeDelivery(
  current: PersistedChannelRouteRecord,
  deliveryId: string,
  requireStaged: boolean,
): PersistedChannelRouteRecord | undefined {
  const hadDelivery = Object.hasOwn(current.deliveries, deliveryId);
  if (requireStaged && !hadDelivery) return undefined;
  if (!hadDelivery && current.consumedDeliveryIds.includes(deliveryId)) return undefined;
  return {
    ...current,
    consumedDeliveryIds: appendBoundedUnique(
      current.consumedDeliveryIds,
      deliveryId,
      MAX_CONSUMED_DELIVERIES,
    ),
    deliveries: hadDelivery ? omitKey(current.deliveries, deliveryId) : current.deliveries,
  };
}

function applySettleTurn(
  current: PersistedChannelRouteRecord,
  turnId: string,
  isLatestTurn: boolean,
  nextState: Record<string, unknown> | undefined,
): PersistedChannelRouteRecord | undefined {
  const existingTurn = Object.hasOwn(current.turns, turnId) ? current.turns[turnId] : undefined;
  const canPromote =
    isLatestTurn && (current.latestTurnId === undefined || current.latestTurnId === turnId);
  const promotedState = canPromote
    ? (nextState ?? existingTurn?.state ?? current.sessionState)
    : current.sessionState;
  const promotedAuth =
    canPromote && existingTurn?.auth !== undefined ? existingTurn.auth : current.sessionAuth;
  const hadTurn = existingTurn !== undefined;
  const stateChanged =
    promotedState !== undefined &&
    (current.sessionState === undefined || !deepEqual(current.sessionState, promotedState));
  const authChanged =
    promotedAuth !== undefined &&
    (current.sessionAuth === undefined || !deepEqual(current.sessionAuth, promotedAuth));
  if (!hadTurn && !stateChanged && !authChanged) return undefined;
  return {
    ...current,
    ...(promotedAuth !== undefined && { sessionAuth: promotedAuth }),
    ...(promotedState !== undefined && { sessionState: promotedState }),
    turns: hadTurn ? omitKey(current.turns, turnId) : current.turns,
  };
}

interface LiveStateSlot {
  state: Record<string, unknown>;
  snapshot: Record<string, unknown>;
}

interface CachedSession {
  version: string | null;
  readFailed: boolean;
  record: PersistedChannelRouteRecord | undefined;
  liveSession: LiveStateSlot | undefined;
  readonly liveTurns: Map<string, LiveStateSlot>;
}

function keepMatchingSlot(
  existing: LiveStateSlot | undefined,
  persisted: Readonly<Record<string, unknown>> | undefined,
): LiveStateSlot | undefined {
  if (existing === undefined || persisted === undefined) return undefined;
  return deepEqual(existing.snapshot, persisted) && deepEqual(existing.state, existing.snapshot)
    ? existing
    : undefined;
}

export function createChannelRouteStore(storage: ChannelRouteStorage, channelName: string) {
  const cache = new Map<string, CachedSession>();

  const emptyCached = (version: string | null, readFailed = false): CachedSession => ({
    liveSession: undefined,
    liveTurns: new Map(),
    readFailed,
    record: undefined,
    version,
  });

  const hydrateCached = (
    prev: CachedSession | undefined,
    version: string,
    record: PersistedChannelRouteRecord,
  ): CachedSession => {
    const liveTurns = new Map<string, LiveStateSlot>();
    if (prev !== undefined) {
      for (const [turnId, existing] of prev.liveTurns) {
        const persisted = Object.hasOwn(record.turns, turnId)
          ? record.turns[turnId]?.state
          : undefined;
        const kept = keepMatchingSlot(existing, persisted);
        if (kept !== undefined) liveTurns.set(turnId, kept);
      }
    }
    return {
      liveSession: keepMatchingSlot(prev?.liveSession, record.sessionState),
      liveTurns,
      readFailed: false,
      record,
      version,
    };
  };

  const loadSession = async (
    sessionId: string,
    options?: { readonly skipStorageRead?: boolean },
  ): Promise<CachedSession> => {
    const existing = cache.get(sessionId);
    if (options?.skipStorageRead === true && existing !== undefined) return existing;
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
      return emptyCached(null, true);
    }
    if (entry === undefined) {
      if (
        existing !== undefined &&
        existing.version === null &&
        existing.record === undefined &&
        !existing.readFailed
      ) {
        return existing;
      }
      const next = emptyCached(null);
      setBounded(cache, sessionId, next, MAX_CACHED_SESSIONS);
      return next;
    }
    if (existing !== undefined && existing.version === entry.version) return existing;
    const inspected = inspectChannelRouteRecord(entry.value, sessionId, channelName);
    if (inspected.kind !== "ok") {
      storeLog.warn(
        inspected.kind === "future-version"
          ? "unsupported future channel route state version; failing closed"
          : "rejected invalid persisted channel route state; failing closed",
        { channel: channelName, sessionId },
      );
      const failed = emptyCached(entry.version, true);
      setBounded(cache, sessionId, failed, MAX_CACHED_SESSIONS);
      return failed;
    }
    const next = hydrateCached(existing, entry.version, inspected.record);
    setBounded(cache, sessionId, next, MAX_CACHED_SESSIONS);
    return next;
  };

  const mutateSession = async (
    sessionId: string,
    mutator: (
      current: PersistedChannelRouteRecord | undefined,
    ) => PersistedChannelRouteRecord | undefined,
    afterWrite?: (cached: CachedSession) => void,
  ): Promise<boolean> => {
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
        return false;
      }
      const inspected =
        entry === undefined
          ? undefined
          : inspectChannelRouteRecord(entry.value, sessionId, channelName);
      if (inspected?.kind === "future-version") {
        storeLog.warn("skipping write over unsupported future channel route state version", {
          channel: channelName,
          sessionId,
        });
        setBounded(cache, sessionId, emptyCached(entry!.version, true), MAX_CACHED_SESSIONS);
        return false;
      }
      const existingRecord = inspected?.kind === "ok" ? inspected.record : undefined;
      const nextRecord = mutator(existingRecord);
      if (nextRecord === undefined) {
        if (entry !== undefined) {
          const prev = cache.get(sessionId);
          if (existingRecord === undefined) {
            setBounded(cache, sessionId, emptyCached(entry.version, true), MAX_CACHED_SESSIONS);
          } else if (prev === undefined || prev.version !== entry.version) {
            setBounded(
              cache,
              sessionId,
              hydrateCached(prev, entry.version, existingRecord),
              MAX_CACHED_SESSIONS,
            );
          }
        }
        return false;
      }
      if (entry !== undefined && existingRecord === undefined) {
        storeLog.warn("replacing invalid persisted channel route state from clean baseline", {
          channel: channelName,
          sessionId,
        });
      }
      const encoded = serializeRecord(nextRecord);
      if (encoded === undefined) {
        storeLog.warn("channel route state exceeded serialization limits; skipping write", {
          channel: channelName,
          sessionId,
        });
        return false;
      }
      let casResult: Awaited<ReturnType<ChannelRouteStorage["cas"]>>;
      try {
        casResult = await storage.cas(key, entry?.version ?? null, encoded);
      } catch {
        storeLog.warn("failed to write channel route state", { channel: channelName, sessionId });
        return false;
      }
      if (casResult.ok) {
        const nextCached = hydrateCached(cache.get(sessionId), casResult.version, nextRecord);
        afterWrite?.(nextCached);
        setBounded(cache, sessionId, nextCached, MAX_CACHED_SESSIONS);
        return true;
      }
    }
    storeLog.warn("exhausted CAS retries persisting channel route state", {
      channel: channelName,
      sessionId,
    });
    return false;
  };

  return {
    async bindTurnFromDelivery(input: {
      readonly adapterState: Record<string, unknown> | undefined;
      readonly deliveryId: string;
      readonly sessionId: string;
      readonly turnId: string;
      readonly turnLine?: number;
    }) {
      if (!isSafeIdentifier(input.turnId) || !isSafeIdentifier(input.deliveryId)) return;
      await mutateSession(input.sessionId, (current) =>
        current === undefined
          ? undefined
          : applyBindTurn(
              current,
              input.adapterState,
              input.deliveryId,
              input.turnId,
              false,
              true,
              input.turnLine,
            ),
      );
    },

    async consumeDelivery(sessionId: string, deliveryId: string) {
      if (!isSafeIdentifier(deliveryId)) return;
      await mutateSession(sessionId, (current) =>
        current === undefined ? undefined : applyConsumeDelivery(current, deliveryId, false),
      );
    },

    async deleteSession(sessionId: string) {
      cache.delete(sessionId);
      await storage.delete(channelRouteStorageKey(sessionId, channelName)).catch(() => undefined);
    },

    evictLocal(sessionId: string) {
      cache.delete(sessionId);
    },

    async hasDelivery(sessionId: string, deliveryId: string): Promise<boolean> {
      if (!isSafeIdentifier(deliveryId)) return false;
      const record = (await loadSession(sessionId)).record;
      return (
        record !== undefined &&
        (Object.hasOwn(record.deliveries, deliveryId) ||
          record.consumedDeliveryIds.includes(deliveryId))
      );
    },

    async hasSession(sessionId: string): Promise<boolean> {
      return (await loadSession(sessionId)).record !== undefined;
    },

    async persistTurnState({
      expectedLatestTurnId,
      isLatestTurn,
      sessionId,
      settled = false,
      state,
      turnId,
    }: {
      readonly expectedLatestTurnId?: string | null;
      readonly isLatestTurn: boolean;
      readonly sessionId: string;
      readonly settled?: boolean;
      readonly state: Record<string, unknown>;
      readonly turnId: string | undefined;
    }) {
      if (turnId !== undefined && !isSafeIdentifier(turnId)) return;
      if (settled && !isLatestTurn) return;
      const cached = cache.get(sessionId);
      const isLiveMatch = (candidate: Record<string, unknown>): boolean => {
        if (turnId === undefined) {
          return (
            cached?.liveSession !== undefined && deepEqual(cached.liveSession.snapshot, candidate)
          );
        }
        if (settled) {
          return (
            cached?.record?.sessionState !== undefined &&
            deepEqual(cached.record.sessionState, candidate)
          );
        }
        const liveTurn = cached?.liveTurns.get(turnId);
        return (
          liveTurn !== undefined &&
          deepEqual(liveTurn.snapshot, candidate) &&
          (!isLatestTurn ||
            (cached?.record?.sessionState !== undefined &&
              deepEqual(cached.record.sessionState, candidate)))
        );
      };
      if (isLiveMatch(state)) return;
      const nextState = toSerializableState(state);
      if (nextState === undefined) {
        storeLog.warn("channel route state is not serializable; skipping persistence", {
          channel: channelName,
          sessionId,
        });
        return;
      }
      if (isLiveMatch(nextState)) return;
      await mutateSession(
        sessionId,
        (current) => {
          if (turnId === undefined) {
            const base = current ?? emptyRecord(sessionId, channelName);
            if (
              expectedLatestTurnId !== undefined &&
              (base.latestTurnId ?? null) !== expectedLatestTurnId
            ) {
              return undefined;
            }
            return base.sessionState !== undefined && deepEqual(base.sessionState, nextState)
              ? undefined
              : { ...base, sessionState: nextState };
          }
          if (current === undefined) return undefined;
          if (settled) {
            if (current.latestTurnId !== turnId) return undefined;
            return current.sessionState !== undefined && deepEqual(current.sessionState, nextState)
              ? undefined
              : { ...current, sessionState: nextState };
          }
          const existingTurn = Object.hasOwn(current.turns, turnId)
            ? current.turns[turnId]
            : undefined;
          if (existingTurn === undefined) return undefined;
          const canPromote =
            isLatestTurn && (current.latestTurnId === undefined || current.latestTurnId === turnId);
          const turnUnchanged =
            existingTurn.state !== undefined && deepEqual(existingTurn.state, nextState);
          const sessionUnchanged =
            !canPromote ||
            (current.sessionState !== undefined && deepEqual(current.sessionState, nextState));
          if (turnUnchanged && sessionUnchanged) return undefined;
          return {
            ...current,
            ...(canPromote && { sessionState: nextState }),
            turns: { ...current.turns, [turnId]: { ...existingTurn, state: nextState } },
          };
        },
        (nextCached) => {
          const snapshot = cloneStateRecord(nextState);
          if (
            turnId !== undefined &&
            !settled &&
            Object.hasOwn(nextCached.record?.turns ?? {}, turnId)
          ) {
            nextCached.liveTurns.set(turnId, { snapshot, state });
          } else if (turnId === undefined) {
            nextCached.liveSession = { snapshot, state };
          } else if (
            isLatestTurn &&
            nextCached.record !== undefined &&
            (nextCached.record.latestTurnId === undefined ||
              nextCached.record.latestTurnId === turnId)
          ) {
            nextCached.liveSession = {
              snapshot: cloneStateRecord(nextState),
              state: cloneStateRecord(nextState),
            };
          }
        },
      );
    },

    async readSession(sessionId: string): Promise<{
      readonly auth: SessionAuthContext | null;
      readonly state: Record<string, unknown> | undefined;
    }> {
      const record = (await loadSession(sessionId)).record;
      return {
        auth: cloneAuth(record?.sessionAuth ?? null),
        state:
          record?.sessionState === undefined ? undefined : cloneStateRecord(record.sessionState),
      };
    },

    async reconcilePrefix({
      actions,
      adapterState,
      latestTurnId,
      sessionId,
    }: {
      readonly actions: readonly PrefixReconcileAction[];
      readonly adapterState: Record<string, unknown> | undefined;
      readonly latestTurnId: string | undefined;
      readonly sessionId: string;
    }) {
      if (actions.length === 0) return;
      const record = (await loadSession(sessionId)).record;
      if (record === undefined) return;
      const hasPendingWork = actions.some((action) =>
        action.kind === "settle"
          ? isSafeIdentifier(action.turnId) && Object.hasOwn(record.turns, action.turnId)
          : isSafeIdentifier(action.deliveryId) &&
            Object.hasOwn(record.deliveries, action.deliveryId),
      );
      if (!hasPendingWork) return;
      await mutateSession(sessionId, (current) => {
        if (current === undefined) return undefined;
        let working = current;
        let changed = false;
        for (const action of actions) {
          let next: PersistedChannelRouteRecord | undefined;
          if (action.kind === "bind") {
            if (isSafeIdentifier(action.turnId) && isSafeIdentifier(action.deliveryId)) {
              next = applyBindTurn(
                working,
                adapterState,
                action.deliveryId,
                action.turnId,
                true,
                action.turnId === latestTurnId,
                action.turnLine,
              );
            }
          } else if (action.kind === "consume") {
            if (isSafeIdentifier(action.deliveryId)) {
              next = applyConsumeDelivery(working, action.deliveryId, true);
            }
          } else if (
            isSafeIdentifier(action.turnId) &&
            Object.hasOwn(working.turns, action.turnId)
          ) {
            next = applySettleTurn(
              working,
              action.turnId,
              action.turnId === latestTurnId,
              undefined,
            );
          }
          if (next !== undefined) {
            working = next;
            changed = true;
          }
        }
        return changed ? working : undefined;
      });
    },

    async resolveTurnContext({
      defaultState,
      fallbackAdapterState,
      progress,
      sessionId,
      turnId,
    }: {
      readonly defaultState: Record<string, unknown> | undefined;
      readonly fallbackAdapterState: Record<string, unknown> | undefined;
      readonly progress: boolean;
      readonly sessionId: string;
      readonly turnId: string | undefined;
    }): Promise<{
      readonly auth: SessionAuthContext | null;
      readonly bound: boolean;
      readonly latestTurnId?: string | null;
      readonly state: Record<string, unknown>;
    }> {
      const loaded = await loadSession(sessionId, { skipStorageRead: progress });
      const hasTurnId = turnId !== undefined && turnId.length > 0;
      if (loaded.readFailed) {
        return {
          auth: null,
          bound: false,
          state: seedChannelState(hasTurnId ? defaultState : fallbackAdapterState, undefined),
        };
      }
      if (hasTurnId) {
        const persistedTurn =
          !FORBIDDEN_KEYS.has(turnId) &&
          loaded.record !== undefined &&
          Object.hasOwn(loaded.record.turns, turnId)
            ? loaded.record.turns[turnId]
            : undefined;
        if (persistedTurn === undefined) {
          return { auth: null, bound: false, state: seedChannelState(defaultState, undefined) };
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
        return { auth: cloneAuth(persistedTurn.auth ?? null), bound: true, state: slot.state };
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
        latestTurnId: loaded.record?.latestTurnId ?? null,
        state: loaded.liveSession.state,
      };
    },

    async seedSession(
      sessionId: string,
      input: {
        readonly auth?: SessionAuthContext | null;
        readonly state: Record<string, unknown>;
      },
    ) {
      const parsedAuth = input.auth === undefined ? undefined : parseSessionAuth(input.auth);
      if (input.auth !== undefined && parsedAuth === undefined) return;
      const nextState = toSerializableState(input.state);
      if (nextState === undefined) return;
      await mutateSession(sessionId, (current) => {
        const base = current ?? emptyRecord(sessionId, channelName);
        const writeAuth = parsedAuth !== undefined && base.sessionAuth === undefined;
        const writeState = base.sessionState === undefined;
        return !writeAuth && !writeState
          ? undefined
          : {
              ...base,
              ...(writeAuth && { sessionAuth: parsedAuth }),
              ...(writeState && { sessionState: nextState }),
            };
      });
    },

    async settleTurn({
      isLatestTurn,
      sessionId,
      state,
      turnId,
    }: {
      readonly isLatestTurn: boolean;
      readonly sessionId: string;
      readonly state?: Record<string, unknown>;
      readonly turnId: string;
    }) {
      if (!isSafeIdentifier(turnId)) return;
      const nextState = state !== undefined ? toSerializableState(state) : undefined;
      await mutateSession(sessionId, (current) =>
        current === undefined
          ? undefined
          : applySettleTurn(current, turnId, isLatestTurn, nextState),
      );
      cache.get(sessionId)?.liveTurns.delete(turnId);
    },

    async stageDelivery(
      sessionId: string,
      deliveryId: string,
      input: {
        readonly auth?: SessionAuthContext | null;
        readonly statePatch?: Record<string, unknown>;
      },
    ): Promise<boolean> {
      if (!isSafeIdentifier(deliveryId)) return false;
      const parsedAuth = input.auth === undefined ? undefined : parseSessionAuth(input.auth);
      if (input.auth !== undefined && parsedAuth === undefined) return false;
      const serializablePatch =
        input.statePatch === undefined ? undefined : toSerializableState(input.statePatch);
      if (input.statePatch !== undefined && serializablePatch === undefined) return false;
      return await mutateSession(sessionId, (current) => {
        const base = current ?? emptyRecord(sessionId, channelName);
        if (
          Object.hasOwn(base.deliveries, deliveryId) ||
          base.consumedDeliveryIds.includes(deliveryId)
        ) {
          return undefined;
        }
        const entry: PersistedChannelDelivery = {
          ...(parsedAuth !== undefined && { auth: parsedAuth }),
          deliveryId,
          ...(serializablePatch !== undefined && { statePatch: serializablePatch }),
        };
        return {
          ...base,
          deliveries: capRecordEntries(
            { ...base.deliveries, [deliveryId]: entry },
            MAX_PERSISTED_DELIVERIES,
          ),
        };
      });
    },

    async unstageDelivery(sessionId: string, deliveryId: string) {
      if (!isSafeIdentifier(deliveryId)) return;
      await mutateSession(sessionId, (current) =>
        current === undefined || !Object.hasOwn(current.deliveries, deliveryId)
          ? undefined
          : { ...current, deliveries: omitKey(current.deliveries, deliveryId) },
      );
    },
  };
}
