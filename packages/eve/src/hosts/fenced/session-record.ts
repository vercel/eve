import { decodeStoredMessage, fromAiSdkMessages } from "#execution/model-port/message-codec.js";
import type { HarnessModelMessage } from "#harness/messages.js";
import type { HarnessSession, HarnessStepInput } from "#harness/types.js";
import { sha256HexAsync } from "#shared/sha256.js";
import type { SessionStorage } from "./storage.js";

export const SESSION_RECORD_SCHEMA_VERSION = 1;
export const SESSION_KEY_PREFIX = "session:";
const HISTORY_CHUNK_PREFIX = "chunk:";
const CHUNK_SIZE = 16;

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
  return (
    record.pendingInputs.length > 0 ||
    record.hasRunnableWork === true ||
    record.cancelRequested === true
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
  for (let start = 0; start < history.length; start += CHUNK_SIZE) {
    const slice = fromAiSdkMessages(history.slice(start, start + CHUNK_SIZE));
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
  for (const chunkId of chunkIds) await storage.delete(chunkStorageKey(chunkId));
}

export async function loadHistoryChunks(
  storage: SessionStorage,
  chunkIds: readonly string[],
): Promise<HarnessModelMessage[]> {
  const out: HarnessModelMessage[] = [];
  for (const chunkId of chunkIds) {
    const entry = await storage.get(chunkStorageKey(chunkId));
    if (entry === undefined) {
      throw new Error(`Missing history chunk "${chunkId}" in session storage.`);
    }
    const parsed = JSON.parse(entry.value) as readonly unknown[];
    out.push(...parsed.map((message) => decodeStoredMessage(message) as HarnessModelMessage));
  }
  return out;
}

export async function hydrateHarnessSession(
  storage: SessionStorage,
  record: SessionRecord,
): Promise<HarnessSession> {
  const history = await loadHistoryChunks(storage, record.historyChunkIds);
  return {
    compaction: record.compaction,
    continuationToken: record.continuationToken,
    history,
    ...(record.rootSessionId !== undefined && { rootSessionId: record.rootSessionId }),
    sessionId: record.sessionId,
    ...(record.state !== undefined && { state: record.state }),
  };
}

const MAX_CAS_RETRIES = 16;

export async function casSessionRecord<T>(
  storage: SessionStorage,
  sessionId: string,
  plan: (
    current: SessionRecord | undefined,
  ) =>
    | { readonly kind: "done"; readonly result: T }
    | { readonly kind: "write"; readonly record: SessionRecord; readonly result: T },
): Promise<T> {
  const key = sessionStorageKey(sessionId);
  for (let attempt = 0; attempt < MAX_CAS_RETRIES; attempt += 1) {
    const existing = await storage.get(key);
    const step = plan(existing === undefined ? undefined : parseSessionRecord(existing.value));
    if (step.kind === "done") return step.result;
    const cas = await storage.cas(key, existing?.version ?? null, JSON.stringify(step.record));
    if (cas.ok) return step.result;
  }
  throw new Error(
    `Failed to commit fenced actor state for session "${sessionId}" after ${MAX_CAS_RETRIES} CAS retries.`,
  );
}
