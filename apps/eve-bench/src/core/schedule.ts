import { createHash } from "node:crypto";

/**
 * Schedules `(task, attempt)` pairs in attempt-major waves with a deterministic per-wave shuffle.
 *
 * Separating repeated attempts across waves prevents a transient provider or infra hiccup from
 * wiping out every attempt of a single task simultaneously (run-level clustering), while sharing
 * `seed` across harnesses keeps every harness executing the same task in roughly the same
 * wall-clock window so time-of-day provider drift cancels out.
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
      const tmp = wave[index]!;
      wave[index] = wave[swap]!;
      wave[swap] = tmp;
    }
    for (const task of wave) scheduled.push({ task, attempt });
  }
  return scheduled;
}

function seededRandom(seed: string): () => number {
  const digest = createHash("sha256").update(seed).digest();
  let state = digest.readUInt32LE(0);
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
