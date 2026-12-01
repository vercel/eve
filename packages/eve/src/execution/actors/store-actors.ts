import type { ActorHead, ActorStore, VersionedHead } from "#execution/actors/actor-store.js";
import { kvActorStore } from "#execution/actors/kv-actor-store.js";
import type { SessionStorage } from "#execution/actors/session-storage.js";
import {
  TakenOverError,
  type ActorActivation,
  type ActorCheckpointInput,
  type Actors,
} from "#execution/actors/types.js";

const MAX_CLAIM_ATTEMPTS = 32;
const DEFAULT_POLL_INTERVAL_MS = 25;

/** Options for `store()` and `memory()` actor hosts. */
export interface StoreActorsOptions {
  readonly pollIntervalMs?: number;
  readonly now?: () => number;
  readonly singleWriter?: boolean;
}

export function storeActors(storage: SessionStorage, options: StoreActorsOptions = {}): Actors {
  if (storage.compareAndSet === undefined && options.singleWriter !== true) {
    throw new Error(
      "store() requires SessionStorage.compareAndSet for single-writer fencing across replicas. Implement compareAndSet, or pass { singleWriter: true } if your host already guarantees a single writer per actor.",
    );
  }
  return actorEngine(
    kvActorStore(storage, { pollIntervalMs: options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS }),
    options,
  );
}

export function actorEngine(
  store: ActorStore,
  options: { readonly now?: () => number } = {},
): Actors {
  const now = options.now ?? (() => Date.now());

  async function claim<TState>(actorId: string): Promise<VersionedHead<TState>> {
    for (let attempt = 0; attempt < MAX_CLAIM_ATTEMPTS; attempt += 1) {
      const current = await store.readHead<TState>(actorId);
      const head = current?.head;
      const claimed = await store.writeHead<TState>(actorId, current, {
        generation: (head?.generation ?? 0) + 1,
        consumedThrough: head?.consumedThrough ?? 0,
        streamEnd: head?.streamEnd ?? 0,
        status: head?.status ?? "active",
        ...(head?.state !== undefined && { state: head.state }),
        ...(head?.alarm !== undefined && { alarm: head.alarm }),
      });
      if (claimed !== undefined) return claimed;
    }
    throw new Error(`Failed to claim actor "${actorId}" after ${MAX_CLAIM_ATTEMPTS} attempts.`);
  }

  async function takenOver(actorId: string, generation: number): Promise<TakenOverError> {
    const latest = await store.readHead(actorId);
    return new TakenOverError(actorId, generation, latest?.head.generation ?? 0);
  }

  async function readStream(actorId: string, afterIndex: number) {
    const current = await store.readHead(actorId);
    return await store.readStream(actorId, afterIndex, current?.head.streamEnd ?? afterIndex);
  }

  return {
    async deliver(actorId, envelope) {
      const seq = await store.appendInbox(actorId, {
        kind: envelope.kind,
        payload: envelope.payload,
        deliveredAt: envelope.deliveredAt ?? now(),
      });
      return { seq };
    },

    async activate<TState>(
      actorId: string,
      fn: (activation: ActorActivation<TState>) => Promise<void>,
    ) {
      let committed = await claim<TState>(actorId);
      const generation = committed.head.generation;
      let streamEnd: number | undefined;

      const commit = async (next: ActorHead<TState>): Promise<void> => {
        const written = await store.writeHead(actorId, committed, next);
        if (written === undefined) throw await takenOver(actorId, generation);
        committed = written;
      };

      const nextHead = (
        input: { readonly state: TState; readonly consumedThrough: number },
        status: ActorHead["status"],
        alarm: ActorHead["alarm"],
      ): ActorHead<TState> => ({
        generation,
        consumedThrough: input.consumedThrough,
        streamEnd: streamEnd ?? committed.head.streamEnd,
        status,
        state: input.state,
        ...(alarm !== undefined && { alarm }),
      });

      const activation: ActorActivation<TState> = {
        actorId,
        generation,
        get state() {
          return committed.head.state;
        },
        get consumedThrough() {
          return committed.head.consumedThrough;
        },
        get status() {
          return committed.head.status;
        },
        readInbox: (afterSeq) => store.readInbox(actorId, afterSeq),
        async *watchInbox(afterSeq, signal) {
          let cursor = afterSeq;
          while (!signal.aborted) {
            const watch = store.watch(actorId, { inboxAfter: cursor }, signal);
            const batch = await store.readInbox(actorId, cursor);
            if (batch.length > 0) {
              watch.cancel();
              for (const item of batch) {
                cursor = item.seq;
                yield item;
              }
              continue;
            }
            if (signal.aborted) {
              watch.cancel();
              return;
            }
            await watch.wait();
          }
        },
        async flushLines(lines) {
          if (lines.length === 0) return;
          const latest = await store.readHead(actorId);
          if (latest?.head.generation !== generation) {
            throw new TakenOverError(actorId, generation, latest?.head.generation ?? 0);
          }
          streamEnd ??=
            (await store.readStream(actorId, committed.head.streamEnd, committed.head.streamEnd))
              .length + committed.head.streamEnd;
          if (!(await store.appendStream(actorId, streamEnd, lines))) {
            throw await takenOver(actorId, generation);
          }
          streamEnd += lines.length;
        },
        async checkpoint(input: ActorCheckpointInput<TState>) {
          const alarm =
            input.alarm === undefined
              ? committed.head.alarm
              : input.alarm === null
                ? undefined
                : input.alarm;
          await commit(nextHead(input, committed.head.status, alarm));
        },
        async complete(input) {
          await commit(nextHead(input, "completed", undefined));
        },
      };

      await fn(activation);
    },

    async readState<TState>(actorId: string) {
      const current = await store.readHead<TState>(actorId);
      const head = current?.head;
      if (head === undefined || head.state === undefined) return undefined;
      return {
        state: head.state,
        consumedThrough: head.consumedThrough,
        generation: head.generation,
        status: head.status,
        ...(head.alarm !== undefined && { alarm: head.alarm }),
      };
    },

    readStream: (actorId, afterIndex = 0) => readStream(actorId, afterIndex),

    async *tail(actorId, tailOptions) {
      let cursor = tailOptions?.afterIndex ?? 0;
      const signal = tailOptions?.signal;
      while (!signal?.aborted) {
        const watch = store.watch(actorId, { streamAfter: cursor, head: true }, signal);
        const current = await store.readHead(actorId);
        const batch = await store.readStream(actorId, cursor, current?.head.streamEnd ?? cursor);
        if (batch.length > 0) {
          watch.cancel();
          for (const line of batch) {
            cursor += 1;
            yield line;
          }
          continue;
        }
        if (current?.head.status === "completed") {
          watch.cancel();
          return;
        }
        if (signal?.aborted) {
          watch.cancel();
          return;
        }
        await watch.wait();
      }
    },
  };
}
