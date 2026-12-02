import type { SessionStorage } from "#execution/actors/session-storage.js";
import {
  TakenOverError,
  type ActorActivation,
  type ActorAlarm,
  type ActorCheckpointInput,
  type ActorEnvelope,
  type Actors,
  type ActorSnapshot,
  type ActorStatus,
} from "#execution/actors/types.js";
import { delay } from "#runtime-env/delay.js";
import { utf8Bytes, utf8String } from "#shared/bytes.js";

const MAX_CAS_ATTEMPTS = 32;
const DEFAULT_POLL_INTERVAL_MS = 25;
const SEQ_PAD_WIDTH = 12;

interface StoredActorHead<TState = unknown> {
  readonly generation: number;
  readonly consumedThrough: number;
  readonly status: ActorStatus;
  readonly state?: TState;
  readonly alarm?: ActorAlarm;
}

interface StoredCounter {
  readonly nextSeq: number;
}

export interface StoreActorsOptions {
  readonly pollIntervalMs?: number;
  readonly now?: () => number;
}

function padSeq(seq: number): string {
  return String(seq).padStart(SEQ_PAD_WIDTH, "0");
}

function headKey(actorId: string): string {
  return `actors/${actorId}/head`;
}

function inboxCounterKey(actorId: string): string {
  return `actors/${actorId}/inbox-seq`;
}

function inboxPrefix(actorId: string): string {
  return `actors/${actorId}/inbox/`;
}

function inboxItemKey(actorId: string, seq: number): string {
  return `${inboxPrefix(actorId)}${padSeq(seq)}`;
}

function streamCounterKey(actorId: string): string {
  return `actors/${actorId}/stream-seq`;
}

function streamPrefix(actorId: string): string {
  return `actors/${actorId}/stream/`;
}

function streamItemKey(actorId: string, index: number): string {
  return `${streamPrefix(actorId)}${padSeq(index)}`;
}

function parseSeqFromKey(key: string, prefix: string): number {
  return Number.parseInt(key.slice(prefix.length), 10);
}

function encodeJson(value: unknown): Uint8Array {
  return utf8Bytes(JSON.stringify(value));
}

function decodeJson<T>(bytes: Uint8Array | undefined): T | undefined {
  if (bytes === undefined) return undefined;
  return JSON.parse(utf8String(bytes)) as T;
}

export function storeActors(storage: SessionStorage, options: StoreActorsOptions = {}): Actors {
  const pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
  const now = options.now ?? (() => Date.now());

  async function mutateKey<T>(key: string, transform: (current: T | undefined) => T): Promise<T> {
    for (let attempt = 0; attempt < MAX_CAS_ATTEMPTS; attempt += 1) {
      const raw = await storage.get(key);
      const current = decodeJson<T>(raw);
      const next = transform(current);
      const encoded = encodeJson(next);
      if (storage.compareAndSet === undefined) {
        await storage.put(key, encoded);
        return next;
      }
      if (await storage.compareAndSet(key, raw, encoded)) {
        return next;
      }
    }
    throw new Error(`Failed to commit key "${key}" after ${MAX_CAS_ATTEMPTS} CAS attempts.`);
  }

  async function assertGeneration(
    actorId: string,
    expectedGeneration: number,
  ): Promise<Uint8Array> {
    const raw = await storage.get(headKey(actorId));
    const head = decodeJson<StoredActorHead>(raw);
    const actual = head?.generation ?? 0;
    if (actual !== expectedGeneration || raw === undefined) {
      throw new TakenOverError(actorId, expectedGeneration, actual);
    }
    return raw;
  }

  async function readInboxAfter(
    actorId: string,
    afterSeq: number,
  ): Promise<readonly ActorEnvelope[]> {
    const prefix = inboxPrefix(actorId);
    const keys = await storage.list(prefix);
    const matching = keys.filter((key) => parseSeqFromKey(key, prefix) > afterSeq);
    if (matching.length === 0) return [];
    const loaded = await Promise.all(matching.map((key) => storage.get(key)));
    const items: ActorEnvelope[] = [];
    let expectedSeq = afterSeq + 1;
    for (const raw of loaded) {
      const parsed = decodeJson<ActorEnvelope>(raw);
      if (parsed === undefined || parsed.seq !== expectedSeq) break;
      items.push(parsed);
      expectedSeq += 1;
    }
    return items;
  }

  async function readStreamAfter(
    actorId: string,
    afterIndex: number,
  ): Promise<readonly Uint8Array[]> {
    const prefix = streamPrefix(actorId);
    const keys = await storage.list(prefix);
    const matching = keys.filter((key) => parseSeqFromKey(key, prefix) > afterIndex);
    if (matching.length === 0) return [];
    const loaded = await Promise.all(matching.map((key) => storage.get(key)));
    const lines: Uint8Array[] = [];
    for (const raw of loaded) {
      if (raw !== undefined) lines.push(raw);
    }
    return lines;
  }

  function waitForKeyChange(keys: readonly string[], signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) return Promise.resolve();
    if (storage.subscribe === undefined) {
      return delay(pollIntervalMs, signal).catch(() => undefined);
    }
    return new Promise<void>((resolve) => {
      let settled = false;
      const unsubscribes: (() => void)[] = [];
      const done = () => {
        if (settled) return;
        settled = true;
        for (const unsubscribe of unsubscribes) unsubscribe();
        signal?.removeEventListener("abort", done);
        resolve();
      };
      for (const key of keys) {
        unsubscribes.push(storage.subscribe!(key, done));
      }
      signal?.addEventListener("abort", done, { once: true });
    });
  }

  return {
    async deliver(actorId, envelope) {
      const counter = await mutateKey<StoredCounter>(inboxCounterKey(actorId), (current) => ({
        nextSeq: (current?.nextSeq ?? 0) + 1,
      }));
      const item: ActorEnvelope = {
        seq: counter.nextSeq,
        kind: envelope.kind,
        payload: envelope.payload,
        deliveredAt: envelope.deliveredAt ?? now(),
      };
      await storage.put(inboxItemKey(actorId, item.seq), encodeJson(item));
      await storage.put(inboxCounterKey(actorId), encodeJson(counter));
      return { seq: item.seq };
    },

    async activate<TState>(
      actorId: string,
      fn: (activation: ActorActivation<TState>) => Promise<void>,
    ) {
      const claimed = await mutateKey<StoredActorHead<TState>>(headKey(actorId), (current) => ({
        generation: (current?.generation ?? 0) + 1,
        consumedThrough: current?.consumedThrough ?? 0,
        status: current?.status ?? "active",
        ...(current?.state !== undefined && { state: current.state }),
        ...(current?.alarm !== undefined && { alarm: current.alarm }),
      }));

      const myGeneration = claimed.generation;
      let currentHead: StoredActorHead<TState> = claimed;

      const commitHead = async (next: StoredActorHead<TState>): Promise<void> => {
        const raw = await assertGeneration(actorId, myGeneration);
        const encoded = encodeJson(next);
        if (storage.compareAndSet === undefined) {
          await storage.put(headKey(actorId), encoded);
          currentHead = next;
          return;
        }
        const ok = await storage.compareAndSet(headKey(actorId), raw, encoded);
        if (!ok) {
          const latest = decodeJson<StoredActorHead>(await storage.get(headKey(actorId)));
          throw new TakenOverError(actorId, myGeneration, latest?.generation ?? 0);
        }
        currentHead = next;
      };

      const activation: ActorActivation<TState> = {
        actorId,
        generation: myGeneration,
        get state() {
          return currentHead.state;
        },
        get consumedThrough() {
          return currentHead.consumedThrough;
        },
        get status() {
          return currentHead.status;
        },
        readInbox: (afterSeq) => readInboxAfter(actorId, afterSeq),
        async *watchInbox(afterSeq, signal) {
          let cursor = afterSeq;
          while (!signal.aborted) {
            const batch = await readInboxAfter(actorId, cursor);
            for (const item of batch) {
              cursor = item.seq;
              yield item;
            }
            if (signal.aborted) return;
            await waitForKeyChange([inboxCounterKey(actorId)], signal);
          }
        },
        async flushLines(lines) {
          if (lines.length === 0) return;
          await assertGeneration(actorId, myGeneration);
          let startSeq = 0;
          const counter = await mutateKey<StoredCounter>(streamCounterKey(actorId), (current) => {
            startSeq = current?.nextSeq ?? 0;
            return { nextSeq: startSeq + lines.length };
          });
          await Promise.all(
            lines.map((line, offset) =>
              storage.put(streamItemKey(actorId, startSeq + offset + 1), line),
            ),
          );
          await storage.put(streamCounterKey(actorId), encodeJson(counter));
          await assertGeneration(actorId, myGeneration);
        },
        async checkpoint(input: ActorCheckpointInput<TState>) {
          const nextAlarm =
            input.alarm === undefined
              ? currentHead.alarm
              : input.alarm === null
                ? undefined
                : input.alarm;
          const next: StoredActorHead<TState> = {
            generation: myGeneration,
            consumedThrough: input.consumedThrough,
            status: currentHead.status,
            state: input.state,
            ...(nextAlarm !== undefined && { alarm: nextAlarm }),
          };
          await commitHead(next);
        },
        async complete(input) {
          const next: StoredActorHead<TState> = {
            generation: myGeneration,
            consumedThrough: input.consumedThrough,
            status: "completed",
            state: input.state,
          };
          await commitHead(next);
        },
      };

      await fn(activation);
    },

    async readState<TState>(actorId: string): Promise<ActorSnapshot<TState> | undefined> {
      const head = decodeJson<StoredActorHead<TState>>(await storage.get(headKey(actorId)));
      if (head === undefined || head.state === undefined) return undefined;
      return {
        state: head.state,
        consumedThrough: head.consumedThrough,
        generation: head.generation,
        status: head.status,
        ...(head.alarm !== undefined && { alarm: head.alarm }),
      };
    },

    readStream(actorId, afterIndex = 0) {
      return readStreamAfter(actorId, afterIndex);
    },

    async *tail(actorId, tailOptions) {
      let cursor = tailOptions?.afterIndex ?? 0;
      const signal = tailOptions?.signal;
      while (!signal?.aborted) {
        const batch = await readStreamAfter(actorId, cursor);
        for (const line of batch) {
          cursor += 1;
          yield line;
        }
        const head = decodeJson<StoredActorHead>(await storage.get(headKey(actorId)));
        if (head?.status === "completed") {
          const finalBatch = await readStreamAfter(actorId, cursor);
          for (const line of finalBatch) {
            cursor += 1;
            yield line;
          }
          return;
        }
        if (signal?.aborted) return;
        await waitForKeyChange([streamCounterKey(actorId), headKey(actorId)], signal);
      }
    },

    async dueAlarms(asOf = now()) {
      const keys = await storage.list("actors/");
      const due: { readonly actorId: string; readonly alarm: ActorAlarm }[] = [];
      for (const key of keys) {
        if (!key.endsWith("/head")) continue;
        const head = decodeJson<StoredActorHead>(await storage.get(key));
        if (head?.status === "active" && head.alarm !== undefined && head.alarm.at <= asOf) {
          const actorId = key.slice("actors/".length, -"/head".length);
          due.push({ actorId, alarm: head.alarm });
        }
      }
      return due;
    },
  };
}
