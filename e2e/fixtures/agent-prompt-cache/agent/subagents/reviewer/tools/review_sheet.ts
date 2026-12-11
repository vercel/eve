import { setTimeout as delay } from "node:timers/promises";

import { defineTool } from "eve/tools";
import { z } from "zod";
import { purchasingSheets } from "../../../../purchasing-sheets";

const EXPECTED_REVIEWERS = 5;
const BARRIER_TIMEOUT_MS = 15_000;
const HOLD_AFTER_BARRIER_MS = 1_500;

interface ReviewBarrier {
  readonly sheets: Set<number>;
  readonly promise: Promise<void>;
  readonly release: () => void;
}

const barriers = new Map<string, ReviewBarrier>();

function getOrCreateBarrier(batchKey: string): ReviewBarrier {
  const existing = barriers.get(batchKey);
  if (existing !== undefined) return existing;

  let resolvePromise!: () => void;
  const promise = new Promise<void>((resolve) => {
    resolvePromise = resolve;
  });
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    clearTimeout(timer);
    if (barriers.get(batchKey) === barrier) {
      barriers.delete(batchKey);
    }
    resolvePromise();
  };
  const timer = setTimeout(release, BARRIER_TIMEOUT_MS);
  timer.unref?.();

  const barrier: ReviewBarrier = {
    sheets: new Set<number>(),
    promise,
    release,
  };
  barriers.set(batchKey, barrier);
  return barrier;
}

async function waitForBarrier(promise: Promise<void>, signal: AbortSignal): Promise<void> {
  if (signal.aborted) {
    throw signal.reason ?? new DOMException("The operation was aborted.", "AbortError");
  }
  await new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      reject(signal.reason ?? new DOMException("The operation was aborted.", "AbortError"));
    };
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      () => {
        signal.removeEventListener("abort", onAbort);
        resolve();
      },
      (error) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

export default defineTool({
  description: "Wait for the purchasing review of one sheet and return its findings.",
  inputSchema: z.object({ sheet: z.number().int().min(1).max(5) }),
  async execute({ sheet }, ctx) {
    const startedAt = Date.now();
    // Synchronize the five sibling reviewers per parent session so all five
    // enter before any completes, guaranteeing parallel overlap in ~2-3s
    // instead of a fixed 15-20s sleep while falling back after 15s if fewer
    // than five reviewers are launched.
    const batchKey = ctx.session.parent?.sessionId ?? ctx.session.id;
    const barrier = getOrCreateBarrier(batchKey);
    barrier.sheets.add(sheet);
    if (barrier.sheets.size >= EXPECTED_REVIEWERS) {
      barrier.release();
    }
    await waitForBarrier(barrier.promise, ctx.abortSignal);
    await delay(HOLD_AFTER_BARRIER_MS, undefined, { signal: ctx.abortSignal });
    return {
      sheet,
      ...purchasingSheets[sheet - 1]!,
      startedAt,
      completedAt: Date.now(),
    };
  },
});
