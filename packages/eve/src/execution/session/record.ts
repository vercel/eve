import type { SessionCheckpoint } from "#execution/session/checkpoint.js";
import { migrateSessionCheckpoint } from "#execution/session/checkpoint-migrations.js";
import type { HandedOn } from "#execution/session/handed-on.js";
import { OPEN_TURN_SCHEMA_VERSION, type OpenTurn } from "#execution/session/open-turn.js";
import { decodeWireBytes, encodeWireBytes } from "#execution/session/wire-codec.js";
import type { HarnessModelMessage } from "#harness/messages.js";
import { sha256Hex } from "#shared/digest.js";

export const SESSION_RECORD_VERSION = 1 as const;
export const MAX_HISTORY_CHUNKS = 32;

export interface HistoryChunkRef {
  readonly id: string;
  readonly count: number;
  readonly digest: string;
}

export interface HistoryChunkStore {
  get(key: string): Promise<Uint8Array | undefined>;
  put(key: string, bytes: Uint8Array): Promise<void>;
  delete(key: string): Promise<void>;
}

export type SessionCheckpointMeta = Omit<SessionCheckpoint, "history">;

export interface SessionRecordHead {
  readonly version: typeof SESSION_RECORD_VERSION;
  readonly generation: number;
  readonly throughSeq: number;
  readonly nextChunkSeq?: number;
  readonly timeoutDeadline?: number;
  readonly openVersion?: number;
  readonly open?: OpenTurn;
  readonly historyChunks: readonly HistoryChunkRef[];
  readonly checkpointMeta: SessionCheckpointMeta;
  readonly handedOn?: readonly HandedOn[];
}

export interface WriteSessionRecordInput {
  readonly sessionId: string;
  readonly generation: number;
  readonly throughSeq: number;
  readonly checkpoint: SessionCheckpoint;
  readonly previous?: SessionRecordHead;
  readonly open?: OpenTurn;
  readonly timeoutDeadline?: number;
  readonly handedOn?: readonly HandedOn[];
  readonly chunks: HistoryChunkStore;
  readonly maxHistoryChunks?: number;
}

export interface WriteSessionRecordResult {
  readonly head: SessionRecordHead;
  readonly writtenChunkIds: readonly string[];
  readonly obsoleteChunkIds: readonly string[];
}

export type OpenTurnRecovery = {
  readonly kind: "cancel-open-turn";
  readonly reason: string;
  readonly previousOpenVersion: number | undefined;
};

export interface ReadSessionRecordResult {
  readonly head: SessionRecordHead;
  readonly checkpoint: SessionCheckpoint;
  readonly open: OpenTurn | undefined;
  readonly recovery?: OpenTurnRecovery;
}

export function historyChunkKey(sessionId: string, chunkId: string): string {
  return `sessions/${sessionId}/chunks/${chunkId}`;
}

export async function writeSessionRecord(
  input: WriteSessionRecordInput,
): Promise<WriteSessionRecordResult> {
  const { history, ...checkpointMeta } = input.checkpoint;
  const previousChunks = input.previous?.historyChunks ?? [];
  const maxChunks = input.maxHistoryChunks ?? MAX_HISTORY_CHUNKS;
  let nextChunkSeq = input.previous?.nextChunkSeq ?? previousChunks.length;
  const writtenChunkIds: string[] = [];
  let nextChunks: HistoryChunkRef[];
  let obsoleteChunkIds: string[];

  const previousCount = previousChunks.reduce((sum, ref) => sum + ref.count, 0);
  const canReusePrefix =
    previousChunks.length > 0 &&
    history.length >= previousCount &&
    prefixMatches(history, previousChunks);

  const needsCoalesce =
    canReusePrefix && history.length > previousCount && previousChunks.length >= maxChunks;

  if (canReusePrefix && !needsCoalesce) {
    nextChunks = [...previousChunks];
    obsoleteChunkIds = [];
    if (history.length > previousCount) {
      const delta = history.slice(previousCount);
      nextChunkSeq += 1;
      const ref = await writeChunk(
        input.sessionId,
        `g${input.generation}-c${nextChunkSeq}`,
        delta,
        input.chunks,
      );
      nextChunks.push(ref);
      writtenChunkIds.push(ref.id);
    }
  } else {
    nextChunks = [];
    if (history.length > 0) {
      nextChunkSeq += 1;
      const ref = await writeChunk(
        input.sessionId,
        `g${input.generation}-c${nextChunkSeq}`,
        history,
        input.chunks,
      );
      nextChunks.push(ref);
      writtenChunkIds.push(ref.id);
    }
    obsoleteChunkIds = previousChunks.map((ref) => ref.id);
  }

  const head: SessionRecordHead = {
    version: SESSION_RECORD_VERSION,
    generation: input.generation,
    throughSeq: input.throughSeq,
    nextChunkSeq,
    ...(input.timeoutDeadline !== undefined && { timeoutDeadline: input.timeoutDeadline }),
    ...(input.open !== undefined && {
      openVersion: OPEN_TURN_SCHEMA_VERSION,
      open: input.open,
    }),
    historyChunks: nextChunks,
    checkpointMeta,
    ...(input.handedOn !== undefined && input.handedOn.length > 0 && { handedOn: input.handedOn }),
  };

  return { head, writtenChunkIds, obsoleteChunkIds };
}

export async function deleteObsoleteHistoryChunks(
  sessionId: string,
  chunkIds: readonly string[],
  chunks: HistoryChunkStore,
): Promise<void> {
  await Promise.all(chunkIds.map((id) => chunks.delete(historyChunkKey(sessionId, id))));
}

export async function readSessionRecord(input: {
  readonly sessionId: string;
  readonly head: SessionRecordHead;
  readonly chunks: HistoryChunkStore;
}): Promise<ReadSessionRecordResult> {
  if (input.head.version !== SESSION_RECORD_VERSION) {
    throw new Error(
      `Unsupported session record version ${String((input.head as { version?: unknown }).version)} for session "${input.sessionId}".`,
    );
  }

  const loadedChunks = await Promise.all(
    input.head.historyChunks.map(async (ref) => {
      const key = historyChunkKey(input.sessionId, ref.id);
      const bytes = await input.chunks.get(key);
      if (bytes === undefined) {
        throw new Error(`Missing history chunk "${ref.id}" for session "${input.sessionId}".`);
      }
      return decodeChunk(bytes, ref.digest);
    }),
  );

  const history = loadedChunks.flat();
  const rawCheckpoint: SessionCheckpoint = {
    ...input.head.checkpointMeta,
    history,
  };
  const migrated = migrateSessionCheckpoint(rawCheckpoint);
  if (migrated.kind !== "current") {
    throw new Error(
      `Session "${input.sessionId}" checkpoint could not be migrated (${migrated.kind})${"detail" in migrated ? `: ${migrated.detail}` : ""}.`,
    );
  }
  const checkpoint = migrated.checkpoint;

  if (input.head.open !== undefined && input.head.openVersion !== OPEN_TURN_SCHEMA_VERSION) {
    return {
      head: input.head,
      checkpoint,
      open: undefined,
      recovery: {
        kind: "cancel-open-turn",
        reason: `Open turn schema version ${String(input.head.openVersion)} cannot be resumed directly on schema version ${OPEN_TURN_SCHEMA_VERSION}; cancelling the open turn while preserving session history.`,
        previousOpenVersion: input.head.openVersion,
      },
    };
  }

  return {
    head: input.head,
    checkpoint,
    open: input.head.open,
  };
}

async function writeChunk(
  sessionId: string,
  id: string,
  messages: readonly HarnessModelMessage[],
  chunks: HistoryChunkStore,
): Promise<HistoryChunkRef> {
  const bytes = encodeWireBytes(messages);
  const digest = sha256Hex(bytes);
  await chunks.put(historyChunkKey(sessionId, id), bytes);
  markChunkMembers(messages, digest);
  return { id, count: messages.length, digest };
}

const decodedChunks = new WeakMap<Uint8Array, readonly HarnessModelMessage[]>();
const chunkMembership = new WeakMap<object, string>();

function decodeChunk(bytes: Uint8Array, digest: string): readonly HarnessModelMessage[] {
  const cached = decodedChunks.get(bytes);
  if (cached !== undefined) return cached;
  const messages = deepFreeze(decodeWireBytes<HarnessModelMessage[]>(bytes));
  markChunkMembers(messages, digest);
  if (isDeeplyImmutable(messages)) decodedChunks.set(bytes, messages);
  return messages;
}

function isDeeplyImmutable(value: unknown): boolean {
  if (typeof value !== "object" || value === null) return true;
  if (
    ArrayBuffer.isView(value) ||
    value instanceof ArrayBuffer ||
    value instanceof URL ||
    value instanceof Date ||
    value instanceof Map ||
    value instanceof Set
  ) {
    return false;
  }
  if (!Object.isFrozen(value)) return false;
  return Object.values(value).every(isDeeplyImmutable);
}

function markChunkMembers(messages: readonly HarnessModelMessage[], digest: string): void {
  messages.forEach((message, index) => {
    if (typeof message === "object" && message !== null && isDeeplyImmutable(message)) {
      chunkMembership.set(message, `${digest}:${index}`);
    }
  });
}

function isKnownChunk(slice: readonly HarnessModelMessage[], digest: string): boolean {
  return slice.every(
    (message, index) =>
      typeof message === "object" &&
      message !== null &&
      chunkMembership.get(message) === `${digest}:${index}`,
  );
}

function deepFreeze<T>(value: T): T {
  if (
    typeof value === "object" &&
    value !== null &&
    !ArrayBuffer.isView(value) &&
    !(value instanceof ArrayBuffer) &&
    !Object.isFrozen(value)
  ) {
    Object.freeze(value);
    for (const child of Object.values(value)) deepFreeze(child);
  }
  return value;
}

function prefixMatches(
  history: readonly HarnessModelMessage[],
  chunks: readonly HistoryChunkRef[],
): boolean {
  let offset = 0;
  for (const ref of chunks) {
    const slice = history.slice(offset, offset + ref.count);
    if (slice.length !== ref.count) return false;
    if (!isKnownChunk(slice, ref.digest) && sha256Hex(encodeWireBytes(slice)) !== ref.digest) {
      return false;
    }
    offset += ref.count;
  }
  return true;
}
