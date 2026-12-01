import type { SessionCheckpoint } from "#execution/session/checkpoint.js";
import { migrateSessionCheckpoint } from "#execution/session/checkpoint-migrations.js";
import type { HandedOn } from "#execution/session/handed-on.js";
import { OPEN_TURN_SCHEMA_VERSION, type OpenTurn } from "#execution/session/open-turn.js";
import type { HarnessModelMessage } from "#harness/messages.js";
import { utf8Bytes, utf8String } from "#shared/bytes.js";
import { sha256Hex } from "#shared/digest.js";

export const SESSION_RECORD_VERSION = 1 as const;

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
  const writtenChunkIds: string[] = [];
  let nextChunks: HistoryChunkRef[];
  let obsoleteChunkIds: string[];

  const previousCount = previousChunks.reduce((sum, ref) => sum + ref.count, 0);
  const canReusePrefix =
    previousChunks.length > 0 &&
    history.length >= previousCount &&
    prefixMatches(history, previousChunks);

  if (canReusePrefix) {
    nextChunks = [...previousChunks];
    obsoleteChunkIds = [];
    if (history.length > previousCount) {
      const delta = history.slice(previousCount);
      const ref = await writeChunk(input.sessionId, delta, input.chunks);
      nextChunks.push(ref);
      writtenChunkIds.push(ref.id);
    }
  } else {
    nextChunks = [];
    if (history.length > 0) {
      const ref = await writeChunk(input.sessionId, history, input.chunks);
      nextChunks.push(ref);
      writtenChunkIds.push(ref.id);
    }
    const kept = new Set(nextChunks.map((ref) => ref.id));
    obsoleteChunkIds = previousChunks.map((ref) => ref.id).filter((id) => !kept.has(id));
  }

  const head: SessionRecordHead = {
    version: SESSION_RECORD_VERSION,
    generation: input.generation,
    throughSeq: input.throughSeq,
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
      return JSON.parse(utf8String(bytes)) as HarnessModelMessage[];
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

export function createInMemoryHistoryChunkStore(): HistoryChunkStore & {
  readonly entries: Map<string, Uint8Array>;
} {
  const entries = new Map<string, Uint8Array>();
  return {
    entries,
    async get(key) {
      return entries.get(key);
    },
    async put(key, bytes) {
      entries.set(key, bytes);
    },
    async delete(key) {
      entries.delete(key);
    },
  };
}

async function writeChunk(
  sessionId: string,
  messages: readonly HarnessModelMessage[],
  chunks: HistoryChunkStore,
): Promise<HistoryChunkRef> {
  const encoded = JSON.stringify(messages);
  const bytes = utf8Bytes(encoded);
  const digest = sha256Hex(bytes);
  const id = digest.slice(0, 24);
  await chunks.put(historyChunkKey(sessionId, id), bytes);
  return { id, count: messages.length, digest };
}

function prefixMatches(
  history: readonly HarnessModelMessage[],
  chunks: readonly HistoryChunkRef[],
): boolean {
  let offset = 0;
  for (const ref of chunks) {
    const slice = history.slice(offset, offset + ref.count);
    if (slice.length !== ref.count) return false;
    if (sha256Hex(JSON.stringify(slice)) !== ref.digest) return false;
    offset += ref.count;
  }
  return true;
}
