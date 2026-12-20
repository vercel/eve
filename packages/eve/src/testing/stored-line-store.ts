import {
  cacheStoredLine,
  chunkKey,
  closedKey,
  createActorLineState,
  linesPrefix,
  newLineTail,
  type ActorLineStore,
} from "#hosts/fenced/session-lines.js";
import type { SessionStorage } from "#hosts/fenced/storage.js";
import { isStoredLine } from "#protocol/session-events/envelope.js";
import { bytesToBase64 } from "#shared/bytes.js";

export interface StoredLineStore extends ActorLineStore {
  open(sessionId: string): WritableStream<Uint8Array>;
  append(sessionId: string, chunk: Uint8Array): Promise<void>;
  appendActive(sessionId: string, chunk: Uint8Array): Promise<boolean>;
  close(sessionId: string): Promise<void>;
  expire(sessionId: string): Promise<void>;
}

const lineDecoder = new TextDecoder();

function endsSession(chunk: Uint8Array): boolean {
  const text = lineDecoder.decode(chunk);
  if (!text.includes('"session.ended"')) return false;
  try {
    const parsed: unknown = JSON.parse(text);
    return (
      isStoredLine(parsed) &&
      "facts" in parsed &&
      parsed.facts.some(
        (fact) =>
          fact !== null &&
          typeof fact === "object" &&
          (fact as { readonly type?: unknown }).type === "session.ended",
      )
    );
  } catch {
    return false;
  }
}

export function createStoredLineStore(storage: SessionStorage): StoredLineStore {
  const { lines, live, serialized, advance, syncFromKeys, ensureLive, wakeAll } =
    createActorLineState(storage);
  type Tail = ReturnType<typeof newLineTail>;
  const failTail = (tail: Tail, reason: unknown): never => {
    tail.failure = { reason };
    wakeAll(tail.waiters);
    throw reason;
  };

  const written = async (tail: Tail, key: string, value: string): Promise<void> => {
    try {
      if (!(await storage.cas(key, null, value)).ok)
        throw new Error(`Session line "${key}" was already written.`);
    } catch (reason) {
      failTail(tail, reason);
    }
  };

  const appendToTail = async (
    sessionId: string,
    tail: Tail,
    chunk: Uint8Array,
  ): Promise<boolean> => {
    const encoded = bytesToBase64(chunk);
    try {
      for (let attempt = 0; attempt < 16; attempt += 1) {
        if ((await storage.cas(chunkKey(sessionId, tail.count), null, encoded)).ok) {
          cacheStoredLine(tail, tail.count, encoded);
          advance(tail, tail.count + 1, false);
          return true;
        }
        await syncFromKeys(sessionId, tail);
        if (tail.closed) return false;
      }
      throw new Error(`Failed to append session line for "${sessionId}" after 16 CAS retries.`);
    } catch (reason) {
      return failTail(tail, reason);
    }
  };

  return {
    ...lines,
    append: (sessionId, chunk) =>
      serialized(sessionId, async () => {
        const tail = await ensureLive(sessionId);
        if (tail.closed || tail.expired) return;
        await appendToTail(sessionId, tail, chunk);
      }),
    appendActive: (sessionId, chunk) =>
      serialized(sessionId, async () => {
        const tail = live.get(sessionId);
        if (tail === undefined || tail.closed || tail.ended || tail.expired) return false;
        return await appendToTail(sessionId, tail, chunk);
      }),
    close: (sessionId) =>
      serialized(sessionId, async () => {
        const tail = await ensureLive(sessionId);
        if (tail.closed) return;
        try {
          await storage.cas(closedKey(sessionId), null, "closed");
        } catch (reason) {
          failTail(tail, reason);
        }
        tail.closed = tail.ended = true;
        wakeAll(tail.waiters);
      }),
    async expire(sessionId) {
      const tail = live.get(sessionId);
      if (tail !== undefined) {
        tail.cache.clear();
        tail.closed = tail.ended = tail.expired = true;
        wakeAll(tail.waiters);
      }
      for (const key of await storage.list(linesPrefix(sessionId))) await storage.delete(key);
    },
    open(sessionId) {
      if (live.has(sessionId)) throw new Error(`Session "${sessionId}" already has a stream.`);
      const tail = newLineTail();
      tail.readers += 1;
      let closedWriter = false;
      const releaseWriter = () => {
        if (closedWriter) return;
        closedWriter = true;
        tail.readers = Math.max(0, tail.readers - 1);
      };
      live.set(sessionId, tail);
      return new WritableStream<Uint8Array>({
        write: (chunk) =>
          serialized(sessionId, async () => {
            if (!tail.ended && endsSession(chunk)) tail.ended = true;
            const encoded = bytesToBase64(chunk);
            await written(tail, chunkKey(sessionId, tail.count), encoded);
            cacheStoredLine(tail, tail.count, encoded);
            tail.count += 1;
            wakeAll(tail.waiters);
          }),
        close: () =>
          serialized(sessionId, async () => {
            try {
              await written(tail, closedKey(sessionId), "closed");
              tail.closed = tail.ended = true;
              wakeAll(tail.waiters);
            } finally {
              releaseWriter();
            }
          }),
        abort() {
          releaseWriter();
        },
      });
    },
  };
}
