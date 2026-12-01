import { createHash } from "node:crypto";

/**
 * Schedules `(task, attempt)` pairs in attempt-major waves with a deterministic per-wave shuffle.
 *
 * Separating repeated attempts across waves keeps one transient provider or infra hiccup from
 * wiping out every attempt of a task, and sharing `seed` across harnesses runs every harness's copy
 * of a task in roughly the same wall-clock window so time-of-day provider drift cancels out.
 */
export function scheduleTrials<T>(
  tasks: readonly T[],
  attempts: number,
  seed = "eve-bench",
): { readonly task: T; readonly attempt: number }[] {
  const scheduled: { readonly task: T; readonly attempt: number }[] = [];
  for (let attempt = 1; attempt <= attempts; attempt++) {
    const wave = [...tasks];
    const random = seededRandom(`${seed}:${attempt}`);
    for (let index = wave.length - 1; index > 0; index--) {
      const swap = Math.floor(random() * (index + 1));
      [wave[index], wave[swap]] = [wave[swap]!, wave[index]!];
    }
    for (const task of wave) scheduled.push({ task, attempt });
  }
  return scheduled;
}

/**
 * Runs `work` over `queue` with `workers` concurrent loops until the queue drains, the signal
 * aborts, or `work` returns false. Settles every loop so callers clean up before rethrowing.
 */
export function drainQueue<T>(
  queue: T[],
  workers: number,
  signal: AbortSignal,
  work: (item: T) => Promise<boolean | void>,
): Promise<PromiseSettledResult<void>[]> {
  return Promise.allSettled(
    Array.from({ length: workers }, async () => {
      while (!signal.aborted) {
        const item = queue.shift();
        if (item === undefined || (await work(item)) === false) return;
      }
    }),
  );
}

/** A FIFO counting semaphore; an aborted waiter leaves the queue without taking a slot. */
export class Slots {
  readonly #limit: number;
  #active = 0;
  readonly #waiters: (() => void)[] = [];

  constructor(limit = Number.POSITIVE_INFINITY) {
    this.#limit = limit;
  }

  /** Resolves true once a slot is held, or false when `signal` aborts first. */
  acquire(signal?: AbortSignal): Promise<boolean> {
    if (signal?.aborted) return Promise.resolve(false);
    if (this.#active < this.#limit) {
      this.#active++;
      return Promise.resolve(true);
    }
    return new Promise((resolve) => {
      const wake = () => {
        signal?.removeEventListener("abort", onAbort);
        if (!signal?.aborted) return resolve(true);
        this.release();
        resolve(false);
      };
      const onAbort = () => {
        const index = this.#waiters.indexOf(wake);
        if (index !== -1) this.#waiters.splice(index, 1);
        resolve(false);
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      this.#waiters.push(wake);
    });
  }

  release(): void {
    const next = this.#waiters.shift();
    if (next) next();
    else this.#active = Math.max(0, this.#active - 1);
  }

  async run<T>(work: () => Promise<T>): Promise<T> {
    await this.acquire();
    try {
      return await work();
    } finally {
      this.release();
    }
  }
}

function seededRandom(seed: string): () => number {
  let state = createHash("sha256").update(seed).digest().readUInt32LE(0);
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
