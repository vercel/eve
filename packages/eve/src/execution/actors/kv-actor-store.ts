import type {
  ActorHead,
  ActorStore,
  ActorWatch,
  VersionedHead,
} from "#execution/actors/actor-store.js";
import type { SessionStorage } from "#execution/actors/session-storage.js";
import type { ActorEnvelope } from "#execution/actors/types.js";
import { decodeWireBytes, encodeWireBytes } from "#execution/session/wire-codec.js";
import { delay } from "#runtime-env/delay.js";

const SEQ_PAD_WIDTH = 12;
const PROBE_WINDOW = 8;
const MAX_SLOT_PROBES = 10_000;

export interface KvActorStoreOptions {
  readonly pollIntervalMs: number;
}

const ALARM_PREFIX = "alarms/";
const headKey = (actorId: string) => `actors/${actorId}/head`;
const alarmKey = (actorId: string) => `${ALARM_PREFIX}${actorId}`;
const inboxKey = (actorId: string, seq: number) =>
  `actors/${actorId}/inbox/${String(seq).padStart(SEQ_PAD_WIDTH, "0")}`;
const streamKey = (actorId: string, index: number) =>
  `actors/${actorId}/stream/${String(index).padStart(SEQ_PAD_WIDTH, "0")}`;

function dueAtOf<TState>(head: ActorHead<TState>): number | undefined {
  const alarmAt = head.alarm?.at;
  const leaseAt = head.leaseUntil;
  if (alarmAt === undefined) return leaseAt;
  if (leaseAt === undefined) return alarmAt;
  return Math.min(alarmAt, leaseAt);
}

function sameBytes(a: Uint8Array | undefined, b: Uint8Array | undefined): boolean {
  if (a === undefined || b === undefined) return a === b;
  return a.byteLength === b.byteLength && a.every((byte, index) => byte === b[index]);
}

const range = (from: number, to: number) =>
  Array.from({ length: Math.max(0, to - from + 1) }, (_, offset) => from + offset);

export function kvActorStore(storage: SessionStorage, options: KvActorStoreOptions): ActorStore {
  const locks = new Map<string, Promise<unknown>>();
  const indexed = storage.list !== undefined;

  function exclusive<T>(key: string, run: () => Promise<T>): Promise<T> {
    const previous = locks.get(key) ?? Promise.resolve();
    const next = previous.then(run, run);
    const settled = next.then(
      () => undefined,
      () => undefined,
    );
    locks.set(key, settled);
    void settled.then(() => {
      if (locks.get(key) === settled) locks.delete(key);
    });
    return next;
  }

  function create(key: string, value: Uint8Array): Promise<boolean> {
    const { compareAndSet } = storage;
    if (compareAndSet !== undefined) return compareAndSet.call(storage, key, undefined, value);
    return exclusive(key, async () => {
      if ((await storage.get(key)) !== undefined) return false;
      await storage.put(key, value);
      return true;
    });
  }

  function getMany(keys: readonly string[]): Promise<readonly (Uint8Array | undefined)[]> {
    if (keys.length === 0) return Promise.resolve([]);
    if (storage.getMany !== undefined) return storage.getMany(keys);
    return Promise.all(keys.map((key) => storage.get(key)));
  }

  async function readSlots(
    keyFor: (seq: number) => string,
    afterSeq: number,
    knownEnd: number,
  ): Promise<Uint8Array[]> {
    const found: Uint8Array[] = [];
    let next = afterSeq + 1;
    let last = Math.max(knownEnd, afterSeq) + 1;
    for (;;) {
      const values = await getMany(range(next, last).map(keyFor));
      for (const value of values) {
        if (value === undefined) return found;
        found.push(value);
      }
      next = last + 1;
      last = next + PROBE_WINDOW - 1;
    }
  }

  async function readHead<TState>(actorId: string): Promise<VersionedHead<TState> | undefined> {
    const raw = await storage.get(headKey(actorId));
    if (raw === undefined) return undefined;
    return { head: decodeWireBytes<ActorHead<TState>>(raw), version: raw };
  }

  return {
    readHead,

    async writeHead(actorId, expected, next) {
      const encoded = encodeWireBytes(next);
      const key = headKey(actorId);
      const nextDue = dueAtOf(next);
      const prevDue = expected === undefined ? undefined : dueAtOf(expected.head);
      if (indexed && nextDue !== undefined) {
        await storage.put(alarmKey(actorId), encodeWireBytes(nextDue));
      }
      const previous = expected?.version as Uint8Array | undefined;
      const { compareAndSet } = storage;
      const written =
        compareAndSet !== undefined
          ? await compareAndSet.call(storage, key, previous, encoded)
          : await exclusive(key, async () => {
              if (!sameBytes(await storage.get(key), previous)) return false;
              await storage.put(key, encoded);
              return true;
            });
      if (!written) return undefined;
      if (indexed && nextDue === undefined && prevDue !== undefined) {
        await storage.delete(alarmKey(actorId));
      }
      return { head: next, version: encoded };
    },

    async appendInbox(actorId, item) {
      const current = await readHead(actorId);
      let seq = (current?.head.consumedThrough ?? 0) + 1;
      for (let probes = 0; probes < MAX_SLOT_PROBES; probes += 1) {
        if (await create(inboxKey(actorId, seq), encodeWireBytes({ ...item, seq }))) return seq;
        const taken = await readSlots((s) => inboxKey(actorId, s), seq, seq);
        seq += 1 + taken.length;
      }
      throw new Error(
        `Could not find a free inbox slot for actor "${actorId}" after ${MAX_SLOT_PROBES} attempts.`,
      );
    },

    async readInbox(actorId, afterSeq) {
      const raws = await readSlots((seq) => inboxKey(actorId, seq), afterSeq, afterSeq);
      return raws.map((raw) => decodeWireBytes<ActorEnvelope>(raw));
    },

    async appendStream(actorId, afterIndex, lines) {
      for (const [offset, line] of lines.entries()) {
        if (!(await create(streamKey(actorId, afterIndex + offset + 1), line))) return false;
      }
      return true;
    },

    readStream(actorId, afterIndex, knownEnd) {
      return readSlots((index) => streamKey(actorId, index), afterIndex, knownEnd);
    },

    ...(indexed && {
      async markDue(actorId: string, at: number) {
        await storage.put(alarmKey(actorId), encodeWireBytes(at));
      },
      async dueAlarms(asOf: number) {
        const keys = (await storage.list!(ALARM_PREFIX)).filter((key) =>
          key.startsWith(ALARM_PREFIX),
        );
        const values = await getMany(keys);
        return keys.flatMap((key, index) => {
          const raw = values[index];
          return raw !== undefined && decodeWireBytes<number>(raw) <= asOf
            ? [key.slice(ALARM_PREFIX.length)]
            : [];
        });
      },
    }),

    watch(actorId, target, signal): ActorWatch {
      if (signal?.aborted) return { wait: () => Promise.resolve(), cancel: () => {} };
      const { subscribe } = storage;
      if (subscribe === undefined) {
        return {
          wait: () => delay(options.pollIntervalMs, signal).catch(() => undefined),
          cancel: () => {},
        };
      }
      const keys = [
        ...(target.inboxAfter === undefined ? [] : [inboxKey(actorId, target.inboxAfter + 1)]),
        ...(target.streamAfter === undefined ? [] : [streamKey(actorId, target.streamAfter + 1)]),
        ...(target.head === true ? [headKey(actorId)] : []),
      ];
      let fired = false;
      let resolveWait: (() => void) | undefined;
      const unsubscribes: (() => void)[] = [];
      const cleanup = () => {
        for (const unsubscribe of unsubscribes.splice(0)) unsubscribe();
        signal?.removeEventListener("abort", onEvent);
      };
      const onEvent = () => {
        fired = true;
        cleanup();
        resolveWait?.();
      };
      for (const key of keys) unsubscribes.push(subscribe.call(storage, key, onEvent));
      signal?.addEventListener("abort", onEvent, { once: true });
      return {
        wait: () =>
          fired || signal?.aborted
            ? Promise.resolve()
            : new Promise<void>((resolve) => {
                resolveWait = resolve;
              }),
        cancel: cleanup,
      };
    },
  };
}
