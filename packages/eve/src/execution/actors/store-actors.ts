import type { ActorHead, ActorStore, VersionedHead } from "#execution/actors/actor-store.js";
import { kvActorStore } from "#execution/actors/kv-actor-store.js";
import type { SessionStorage } from "#execution/actors/session-storage.js";
import {
  TakenOverError,
  type ActorActivation,
  type ActorCheckpointInput,
  type ActorLease,
  type Actors,
} from "#execution/actors/types.js";

const MAX_CLAIM_ATTEMPTS = 32;
const DEFAULT_POLL_INTERVAL_MS = 25;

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

  async function claim<TState>(
    actorId: string,
    lease: ActorLease | undefined,
  ): Promise<VersionedHead<TState> | undefined> {
    for (let attempt = 0; attempt < MAX_CLAIM_ATTEMPTS; attempt += 1) {
      const current = await store.readHead<TState>(actorId);
      const head = current?.head;
      if (lease !== undefined && head?.status === "completed") {
        return undefined;
      }
      if (lease !== undefined && head?.leaseUntil !== undefined && head.leaseUntil > lease.now) {
        return undefined;
      }
      const claimed = await store.writeHead<TState>(actorId, current, {
        generation: (head?.generation ?? 0) + 1,
        consumedThrough: head?.consumedThrough ?? 0,
        streamEnd: head?.streamEnd ?? 0,
        status: head?.status ?? "active",
        ...(head?.state !== undefined && { state: head.state }),
        ...(head?.alarm !== undefined && { alarm: head.alarm }),
        ...(lease !== undefined
          ? { leaseUntil: lease.until }
          : head?.leaseUntil !== undefined
            ? { leaseUntil: head.leaseUntil }
            : {}),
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
      const deliveredAt = envelope.deliveredAt ?? now();
      const seq = await store.appendInbox(actorId, {
        kind: envelope.kind,
        payload: envelope.payload,
        deliveredAt,
      });
      await store.markDue?.(actorId, deliveredAt);
      return { seq };
    },

    async activate<TState>(
      actorId: string,
      fn: (activation: ActorActivation<TState>) => Promise<void>,
      activateOptions?: { readonly lease?: ActorLease },
    ) {
      const claimed = await claim<TState>(actorId, activateOptions?.lease);
      if (claimed === undefined) return false;
      let committed = claimed;
      const generation = committed.head.generation;
      let streamEnd: number | undefined;

      const queued: Uint8Array[] = [];
      let flushing: Promise<void> | undefined;
      const writeLines = async (lines: readonly Uint8Array[]): Promise<void> => {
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
      };
      let hasFlushError = false;
      let flushError: unknown;
      let commitWaiting = false;
      const startBackgroundDrain = (): void => {
        const next = drainQueued();
        next.catch(() => undefined);
        flushing = next;
      };

      const drainQueued = async (): Promise<void> => {
        try {
          while (queued.length > 0) {
            const batch = queued.splice(0);
            await writeLines(batch);
            if (commitWaiting) break;
          }
        } catch (error) {
          hasFlushError = true;
          flushError = error;
          throw error;
        } finally {
          flushing = undefined;
          if (!hasFlushError && queued.length > 0 && !commitWaiting) {
            startBackgroundDrain();
          }
        }
      };

      const flushPending = async (): Promise<void> => {
        if (hasFlushError) throw flushError;
        if (flushing === undefined && queued.length === 0) return;
        commitWaiting = true;
        try {
          if (flushing !== undefined) await flushing;
          if (hasFlushError) throw flushError;
          if (queued.length > 0) {
            flushing = drainQueued();
            await flushing;
          }
          if (hasFlushError) throw flushError;
        } finally {
          commitWaiting = false;
          if (!hasFlushError && flushing === undefined && queued.length > 0) {
            startBackgroundDrain();
          }
        }
      };

      let commits: Promise<unknown> = Promise.resolve();
      const commit = (next: () => ActorHead<TState>, flush = true): Promise<void> => {
        const run = commits.then(async () => {
          if (flush) await flushPending();
          const written = await store.writeHead(actorId, committed, next());
          if (written === undefined) throw await takenOver(actorId, generation);
          committed = written;
        });
        commits = run.catch(() => undefined);
        return run;
      };

      const nextHead = (
        input: {
          readonly state: TState;
          readonly consumedThrough: number;
          readonly releaseLease?: boolean;
        },
        status: ActorHead["status"],
        alarm: ActorHead["alarm"],
      ): ActorHead<TState> => ({
        generation,
        consumedThrough: input.consumedThrough,
        streamEnd: streamEnd ?? committed.head.streamEnd,
        status,
        state: input.state,
        ...(alarm !== undefined && { alarm }),
        ...(status !== "completed" &&
          input.releaseLease !== true &&
          committed.head.leaseUntil !== undefined && { leaseUntil: committed.head.leaseUntil }),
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
        async renewLease(at) {
          await commit(
            () => ({
              ...committed.head,
              streamEnd: streamEnd ?? committed.head.streamEnd,
              leaseUntil: at,
            }),
            false,
          );
        },

        flushLines(lines) {
          if (hasFlushError) return Promise.reject(flushError);
          if (lines.length === 0) return flushPending();
          queued.push(...lines);
          flushing ??= drainQueued();
          return flushing;
        },
        async checkpoint(input: ActorCheckpointInput<TState>) {
          const alarm = () =>
            input.alarm === undefined
              ? committed.head.alarm
              : input.alarm === null
                ? undefined
                : input.alarm;
          await commit(() => nextHead(input, committed.head.status, alarm()));
        },
        async complete(input) {
          await commit(() => nextHead(input, "completed", undefined));
        },
      };

      await fn(activation);
      return true;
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

    ...(store.dueAlarms !== undefined && { dueAlarms: store.dueAlarms.bind(store) }),

    async *tail(actorId, tailOptions) {
      let cursor = tailOptions?.afterIndex ?? 0;
      let knownEnd = cursor;
      const signal = tailOptions?.signal;
      while (!signal?.aborted) {
        const watch = store.watch(actorId, { streamAfter: cursor, head: true }, signal);
        const batch = await store.readStream(actorId, cursor, knownEnd);
        if (batch.length === 0) {
          const current = await store.readHead(actorId);
          knownEnd = Math.max(knownEnd, current?.head.streamEnd ?? 0);
          if (current?.head.status === "completed") {
            watch.cancel();
            yield* await store.readStream(actorId, cursor, knownEnd);
            return;
          }
        }
        if (batch.length > 0) {
          watch.cancel();
          for (const line of batch) {
            cursor += 1;
            yield line;
          }
          continue;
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
