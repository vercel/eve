import { pendingSessionEnd } from "#shared/continuation.js";
import type { HarnessModelMessage } from "#harness/messages.js";
import { storedProjection } from "#harness/session-machine/view.js";
import type { HarnessSession, HarnessStepInput } from "#harness/types.js";
import { isSteeringDelivery } from "#kernel/admission.js";
import { principalOf, type PrincipalAuth } from "#kernel/principal.js";
import { activeTurnIdOf } from "#protocol/session-projection.js";
import { openRequests } from "#protocol/session-projection/reader.js";
import { sha256HexAsync } from "#shared/sha256.js";
import type { SessionStorage } from "./storage.js";

export const SESSION_RECORD_SCHEMA_VERSION = 1;
export const SESSION_KEY_PREFIX = "session:";
export const ALARM_KEY_PREFIX = "alarm:";
const ALARM_INDEXED_SENTINEL = `${ALARM_KEY_PREFIX}__indexed__`;
const ORPHAN_INTENT_GRACE_MS = 60_000;
const HISTORY_CHUNK_PREFIX = "chunk:";
export const HISTORY_CHUNK_SIZE = 16;

export function alarmStorageKey(sessionId: string, fence: number): string {
  return `${ALARM_KEY_PREFIX}${sessionId}:${fence}`;
}

export function parseAlarmStorageKey(
  key: string,
): { readonly sessionId: string; readonly fence: number } | undefined {
  if (!key.startsWith(ALARM_KEY_PREFIX) || key === ALARM_INDEXED_SENTINEL) return undefined;
  const rest = key.slice(ALARM_KEY_PREFIX.length);
  const sep = rest.lastIndexOf(":");
  if (sep <= 0) return undefined;
  const fence = Number(rest.slice(sep + 1));
  if (!Number.isSafeInteger(fence) || fence < 0) return undefined;
  return { fence, sessionId: rest.slice(0, sep) };
}

export function hasTurnPayload(entry: HarnessStepInput): boolean {
  return entry.message !== undefined || (entry.context !== undefined && entry.context.length > 0);
}

export function canAdmitDuringActiveTurn(
  state: SessionRecord["state"],
  entry: HarnessStepInput,
  fallbackTurnAuth?: PrincipalAuth | null,
  serializedContext?: SessionRecord["serializedContext"],
): boolean {
  if (
    (entry.answers !== undefined && entry.answers.length > 0) ||
    (entry.runtimeActionResults !== undefined && entry.runtimeActionResults.length > 0)
  ) {
    return true;
  }
  const persistedTurnAuth = (serializedContext?.["eve.auth"] ??
    (state?.context as Record<string, unknown> | undefined)?.["eve.auth"]) as
    | PrincipalAuth
    | null
    | undefined;
  const turnAuth = persistedTurnAuth !== undefined ? persistedTurnAuth : fallbackTurnAuth;
  const paused = openRequests(storedProjection(state).view).length > 0;
  return isSteeringDelivery(
    {
      ...(entry.auth !== undefined && { auth: entry.auth }),
      payloads: [{ answers: entry.answers, message: entry.message }],
      ...(entry.principalPolicy !== undefined && { principalPolicy: entry.principalPolicy }),
      ...(entry.turnPolicy !== undefined && { turnPolicy: entry.turnPolicy }),
    },
    { callerCallId: undefined, principal: principalOf(turnAuth) },
    { paused },
  );
}

export function hasAdmittablePendingInput(
  record: Pick<SessionRecord, "pendingInputs" | "serializedContext" | "state">,
): boolean {
  if (record.pendingInputs.length === 0) return false;
  if (activeTurnIdOf(storedProjection(record.state)) === undefined) return true;
  return record.pendingInputs.some((entry) =>
    canAdmitDuringActiveTurn(record.state, entry, undefined, record.serializedContext),
  );
}

export function alarmWakeAtOf(record: SessionRecord, ended: boolean): number | undefined {
  if (ended) return undefined;
  if (record.ownerId !== undefined && record.leaseExpiresAt !== undefined) {
    return record.leaseExpiresAt;
  }
  if (record.wakeAt !== undefined) return record.wakeAt;
  if (
    record.hasRunnableWork === true ||
    hasAdmittablePendingInput(record) ||
    record.cancelRequested === true
  ) {
    return 0;
  }
  return undefined;
}

function alarmOwnerIdOf(record: SessionRecord, ended: boolean): string | undefined {
  if (ended) return undefined;
  if (record.ownerId !== undefined && record.leaseExpiresAt !== undefined) {
    return record.ownerId;
  }
  return undefined;
}

export async function syncAlarmIndex(
  storage: SessionStorage,
  sessionId: string,
  fence: number,
  wakeAt: number | undefined,
  intentAt?: number,
  ownerId?: string,
): Promise<boolean> {
  const key = alarmStorageKey(sessionId, fence);
  if (wakeAt === undefined) {
    await storage.delete(key);
    return true;
  }
  const payload = JSON.stringify({
    ...(intentAt !== undefined && { intentAt }),
    ...(ownerId !== undefined && { ownerId }),
    wakeAt,
  });
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const existing = await storage.get(key);
    if (existing?.value === payload) return true;
    const result = await storage.cas(key, existing?.version ?? null, payload);
    if (result.ok) return true;
  }
  return false;
}

async function ensureAlarmIndexBackfilled(
  storage: SessionStorage,
  isEnded: (record: SessionRecord) => boolean,
  onError?: (error: unknown, key: string) => void,
): Promise<void> {
  const marker = await storage.get(ALARM_INDEXED_SENTINEL);
  if (marker !== undefined) return;
  let allSucceeded = true;
  for (const key of await storage.list(SESSION_KEY_PREFIX)) {
    try {
      const entry = await storage.get(key);
      if (entry === undefined) continue;
      const record = parseSessionRecord(entry.value);
      const ended = isEnded(record);
      const wakeAt = alarmWakeAtOf(record, ended);
      if (wakeAt !== undefined) {
        const synced = await syncAlarmIndex(
          storage,
          record.sessionId,
          record.fence,
          wakeAt,
          undefined,
          alarmOwnerIdOf(record, ended),
        );
        if (!synced) allSucceeded = false;
      }
    } catch (error) {
      allSucceeded = false;
      onError?.(error, key);
    }
  }
  if (allSucceeded) {
    await storage.cas(ALARM_INDEXED_SENTINEL, null, "1").catch(() => undefined);
  }
}

export async function scanAlarmIndex(
  storage: SessionStorage,
  at: number,
  isEnded: (record: SessionRecord) => boolean,
  onError?: (error: unknown, key: string) => void,
  isOwnerAlive?: (ownerId: string) => Promise<boolean> | boolean,
): Promise<readonly string[]> {
  await ensureAlarmIndexBackfilled(storage, isEnded, onError);
  const due = new Set<string>();
  const checked = new Set<string>();
  const ownerDead = async (ownerId: string | undefined): Promise<boolean> => {
    if (ownerId === undefined || isOwnerAlive === undefined) return false;
    return !(await Promise.resolve(isOwnerAlive(ownerId)).catch(() => true));
  };
  const isRecordDue = async (record: SessionRecord): Promise<boolean> => {
    if (isSessionDue(record, at)) return true;
    if (isSessionLeaseActive(record, at) && (await ownerDead(record.ownerId))) {
      return isSessionDue({ ...record, leaseExpiresAt: undefined, ownerId: undefined }, at);
    }
    return false;
  };
  for (const key of await storage.list(ALARM_KEY_PREFIX)) {
    const parsedKey = parseAlarmStorageKey(key);
    if (parsedKey === undefined) continue;
    const { fence, sessionId } = parsedKey;
    try {
      const alarmEntry = await storage.get(key);
      if (alarmEntry === undefined) continue;
      const parsed = JSON.parse(alarmEntry.value) as {
        readonly intentAt?: unknown;
        readonly ownerId?: unknown;
        readonly wakeAt?: unknown;
      };
      if (typeof parsed.wakeAt !== "number") continue;
      if (parsed.wakeAt > at) {
        const deadAlarmOwner =
          typeof parsed.ownerId === "string" && (await ownerDead(parsed.ownerId));
        if (!deadAlarmOwner) continue;
      }
      const freshIntent =
        typeof parsed.intentAt === "number" && at - parsed.intentAt < ORPHAN_INTENT_GRACE_MS;
      const sessionEntry = await storage.get(sessionStorageKey(sessionId));
      if (sessionEntry === undefined) {
        if (!freshIntent) await storage.delete(key).catch(() => undefined);
        continue;
      }
      const record = parseSessionRecord(sessionEntry.value);
      const ended = isEnded(record);
      if (ended) {
        await storage.delete(key).catch(() => undefined);
        checked.add(sessionId);
        continue;
      }
      if (record.fence < fence) {
        if (!freshIntent) await storage.delete(key).catch(() => undefined);
        continue;
      }
      if (record.fence > fence) {
        const nextWake = alarmWakeAtOf(record, false);
        let replacementSynced = nextWake === undefined;
        if (nextWake !== undefined) {
          replacementSynced = await syncAlarmIndex(
            storage,
            sessionId,
            record.fence,
            nextWake,
            undefined,
            alarmOwnerIdOf(record, false),
          ).catch(() => false);
        }
        if (replacementSynced) {
          await storage.delete(key).catch(() => undefined);
        }
        if (!checked.has(sessionId) && (await isRecordDue(record))) {
          due.add(record.sessionId);
        }
        checked.add(sessionId);
        continue;
      }
      checked.add(sessionId);
      if (!(await isRecordDue(record))) {
        const nextWake = alarmWakeAtOf(record, false);
        await syncAlarmIndex(
          storage,
          sessionId,
          fence,
          nextWake,
          undefined,
          alarmOwnerIdOf(record, false),
        ).catch(() => undefined);
        continue;
      }
      due.add(record.sessionId);
    } catch (error) {
      onError?.(error, key);
    }
  }
  return [...due];
}

export type SessionActorStatus = "idle" | "running" | "parked";

export interface SessionRecord {
  readonly schemaVersion: 1;
  readonly sessionId: string;
  readonly actorName?: string;
  readonly rootSessionId?: string;
  readonly continuationToken: string;
  readonly fence: number;
  readonly ownerId?: string;
  readonly leaseExpiresAt?: number;
  readonly wakeAt?: number;
  readonly hasRunnableWork?: true;
  readonly cancelRequested?: true;
  readonly compaction: HarnessSession["compaction"];
  readonly outputSchema?: HarnessSession["outputSchema"];
  readonly state?: HarnessSession["state"];
  readonly serializedContext?: Record<string, unknown>;
  readonly historyChunkIds: readonly string[];
  readonly retiredChunkIds?: readonly string[];
  readonly pendingInputs: readonly HarnessStepInput[];
  readonly deliveredIds?: readonly string[];
  readonly nextLineSeq?: number;
  readonly pendingLines?: readonly { readonly seq: number; readonly encoded: string }[];
  readonly linesClosed?: boolean;
  readonly turnSteps?: { readonly turnId: string; readonly steps: number };
  readonly updatedAt: number;
}

export function deliveryIdOf(input: HarnessStepInput | undefined): string | undefined {
  return input?.deliveries?.[0]?.deliveryId;
}

export function isSessionLeaseActive(record: SessionRecord, now: number): boolean {
  return (
    record.ownerId !== undefined &&
    record.leaseExpiresAt !== undefined &&
    record.leaseExpiresAt > now
  );
}

export function deriveSessionStatus(
  record: SessionRecord,
  openInteractionCount: number,
  now: number,
): SessionActorStatus {
  if (isSessionLeaseActive(record, now) || hasQueuedWork(record)) return "running";
  if (openInteractionCount > 0 || record.wakeAt !== undefined) return "parked";
  return "idle";
}

function hasQueuedWork(record: SessionRecord): boolean {
  const ended =
    record.state !== undefined && storedProjection(record.state).view.session.status === "ended";
  return (
    hasAdmittablePendingInput(record) ||
    record.hasRunnableWork === true ||
    record.cancelRequested === true ||
    (!ended &&
      record.serializedContext !== undefined &&
      pendingSessionEnd(record.serializedContext) !== undefined)
  );
}

export function isSessionDue(record: SessionRecord, now: number): boolean {
  return (
    (record.wakeAt !== undefined && record.wakeAt <= now) ||
    (!isSessionLeaseActive(record, now) && hasQueuedWork(record))
  );
}

export function sessionStorageKey(sessionId: string): string {
  return `${SESSION_KEY_PREFIX}${sessionId}`;
}

export function chunkStorageKey(chunkId: string): string {
  return `${HISTORY_CHUNK_PREFIX}${chunkId}`;
}

export function createInitialSessionRecord(
  sessionId: string,
  now: number,
  meta?: { readonly actorName?: string; readonly rootSessionId?: string },
): SessionRecord {
  return {
    ...(meta?.actorName !== undefined && { actorName: meta.actorName }),
    compaction: {},
    continuationToken: `actor:${sessionId}`,
    fence: 0,
    historyChunkIds: [],
    pendingInputs: [],
    ...(meta?.rootSessionId !== undefined && { rootSessionId: meta.rootSessionId }),
    schemaVersion: SESSION_RECORD_SCHEMA_VERSION,
    sessionId,
    updatedAt: now,
  };
}

export function parseSessionRecord(raw: string): SessionRecord {
  const parsed = JSON.parse(raw) as SessionRecord;
  if (parsed?.schemaVersion !== SESSION_RECORD_SCHEMA_VERSION) {
    throw new Error(`Unsupported SessionRecord schemaVersion: ${String(parsed?.schemaVersion)}.`);
  }
  return parsed;
}

export async function saveHistoryChunks(
  storage: SessionStorage,
  sessionId: string,
  history: readonly HarnessModelMessage[],
  knownChunkIds: readonly string[] = [],
  staged: string[] = [],
): Promise<readonly string[]> {
  if (history.length === 0) return [];
  const known = new Map(knownChunkIds.map((chunkId) => [chunkDigestOf(chunkId), chunkId]));
  const writeId = crypto.randomUUID();
  const chunkIds: string[] = [];
  for (let start = 0; start < history.length; start += HISTORY_CHUNK_SIZE) {
    const slice = history.slice(start, start + HISTORY_CHUNK_SIZE);
    const payload = JSON.stringify(slice);
    const digest = (await sha256HexAsync(`${sessionId}\n${payload}`)).slice(0, 32);
    let chunkId = known.get(digest);
    if (chunkId === undefined) {
      chunkId = `${digest}.${writeId}`;
      staged.push(chunkId);
      const written = await storage.cas(chunkStorageKey(chunkId), null, payload);
      if (!written.ok) throw new Error(`History chunk "${chunkId}" already exists.`);
      known.set(digest, chunkId);
    }
    chunkIds.push(chunkId);
  }
  return chunkIds;
}

function chunkDigestOf(chunkId: string): string {
  return chunkId.split(".", 1)[0]!;
}

export function chunksOutside(
  chunkIds: readonly string[] | undefined,
  ...kept: readonly (readonly string[] | undefined)[]
): string[] {
  const keep = new Set(kept.flatMap((ids) => ids ?? []));
  return [...new Set(chunkIds)].filter((chunkId) => !keep.has(chunkId));
}

export async function deleteHistoryChunks(
  storage: SessionStorage,
  chunkIds: readonly string[],
): Promise<void> {
  await Promise.all(chunkIds.map((chunkId) => storage.delete(chunkStorageKey(chunkId))));
}

export async function loadHistoryChunks(
  storage: SessionStorage,
  chunkIds: readonly string[],
): Promise<HarnessModelMessage[]> {
  const entries = await Promise.all(
    chunkIds.map((chunkId) => storage.get(chunkStorageKey(chunkId))),
  );
  const out: HarnessModelMessage[] = [];
  for (let index = 0; index < chunkIds.length; index += 1) {
    const entry = entries[index];
    if (entry === undefined) {
      throw new Error(`Missing history chunk "${chunkIds[index]}" in session storage.`);
    }
    out.push(...(JSON.parse(entry.value) as HarnessModelMessage[]));
  }
  return out;
}

export async function hydrateHarnessSession(
  storage: SessionStorage,
  record: SessionRecord,
  tail: readonly HarnessModelMessage[] = [],
): Promise<HarnessSession> {
  const history = [...(await loadHistoryChunks(storage, record.historyChunkIds)), ...tail];
  return {
    compaction: record.compaction,
    continuationToken: record.continuationToken,
    history,
    ...(record.outputSchema !== undefined && { outputSchema: record.outputSchema }),
    ...(record.rootSessionId !== undefined && { rootSessionId: record.rootSessionId }),
    sessionId: record.sessionId,
    ...(record.state !== undefined && { state: record.state }),
  };
}

const MAX_CAS_RETRIES = 16;

export interface KnownSessionRecord {
  readonly record: SessionRecord;
  readonly version: string;
}

export async function casSessionRecord<T>(
  storage: SessionStorage,
  sessionId: string,
  plan: (
    current: SessionRecord | undefined,
  ) =>
    | { readonly kind: "done"; readonly result: T }
    | { readonly kind: "write"; readonly record: SessionRecord; readonly result: T },
  options?: {
    readonly known?: KnownSessionRecord;
    readonly onWritten?: (written: KnownSessionRecord) => void;
  },
): Promise<T> {
  const key = sessionStorageKey(sessionId);
  let optimistic = options?.known;
  for (let attempt = 0; attempt < MAX_CAS_RETRIES; attempt += 1) {
    const current = optimistic;
    optimistic = undefined;
    const existing = current === undefined ? await storage.get(key) : undefined;
    const step = plan(
      current?.record ?? (existing === undefined ? undefined : parseSessionRecord(existing.value)),
    );
    if (step.kind === "done") {
      if (current !== undefined) continue;
      return step.result;
    }
    const cas = await storage.cas(
      key,
      current?.version ?? existing?.version ?? null,
      JSON.stringify(step.record),
    );
    if (cas.ok) {
      options?.onWritten?.({ record: step.record, version: cas.version });
      return step.result;
    }
  }
  throw new Error(
    `Failed to commit fenced actor state for session "${sessionId}" after ${MAX_CAS_RETRIES} CAS retries.`,
  );
}
