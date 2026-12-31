function nextMacrotask(callback: () => void): void {
  if (typeof setImmediate === "function") {
    setImmediate(callback);
    return;
  }
  if (typeof MessageChannel === "function") {
    const { port1, port2 } = new MessageChannel();
    port1.onmessage = () => {
      port1.close();
      port2.close();
      callback();
    };
    port2.postMessage(undefined);
    return;
  }
  queueMicrotask(callback);
}

export async function flushQuiescence(turns = 4): Promise<void> {
  for (let i = 0; i < turns; i += 1) {
    await Promise.resolve();
    await new Promise<void>(nextMacrotask);
  }
  await Promise.resolve();
}

export type CausalEdge = `${string} -> ${string}`;

export function transitiveReduction<T extends string>(
  nodes: readonly T[],
  reach: ReadonlyMap<T, ReadonlySet<T>>,
): `${T} -> ${T}`[] {
  const edges: `${T} -> ${T}`[] = [];
  for (const from of nodes) {
    const direct = reach.get(from);
    if (!direct) continue;
    for (const to of direct) {
      if (
        from !== to &&
        ![...direct].some((mid) => mid !== from && mid !== to && reach.get(mid)?.has(to))
      ) {
        edges.push(`${from} -> ${to}`);
      }
    }
  }
  return edges.sort();
}

export async function extractCausalDag(
  nodes: readonly string[],
  runOnce: (enter: (node: string) => Promise<void>) => Promise<unknown>,
): Promise<readonly CausalEdge[]> {
  const reach = new Map<string, Set<string>>();
  for (const target of nodes) {
    const entered = new Set<string>();
    let release!: () => void;
    const stall = new Promise<void>((resolve) => {
      release = resolve;
    });
    let markTargetEntered!: () => void;
    const targetEntered = new Promise<void>((resolve) => {
      markTargetEntered = resolve;
    });
    let failure: { readonly error: unknown } | undefined;
    const running = Promise.resolve()
      .then(() =>
        runOnce((node) => {
          entered.add(node);
          if (node === target) {
            markTargetEntered();
            return stall;
          }
          return Promise.resolve();
        }),
      )
      .catch((error: unknown) => {
        failure = { error };
      });
    try {
      await Promise.race([targetEntered, running]);
      await flushQuiescence();
      reach.set(target, new Set(nodes.filter((n) => n !== target && !entered.has(n))));
    } finally {
      release();
      await running;
    }
    if (failure !== undefined) throw failure.error;
    for (const node of nodes) {
      if (!entered.has(node)) throw new Error(`extractCausalDag: node "${node}" was not entered.`);
    }
  }
  return transitiveReduction(nodes, reach);
}

function errorHasCause(error: unknown, target: unknown): boolean {
  const seen = new Set<unknown>();
  let current: unknown = error;
  while (current !== undefined && current !== null && !seen.has(current)) {
    if (current === target) return true;
    seen.add(current);
    current = typeof current === "object" && "cause" in current ? current.cause : undefined;
  }
  return false;
}

export async function assertFailFastCancellation<T extends string>(
  nodes: readonly T[],
  runOnce: (
    enter: (node: T, signal?: AbortSignal) => Promise<void>,
    failingNode: T,
  ) => Promise<unknown>,
): Promise<void> {
  for (const failingNode of nodes) {
    const entered = new Map<T, AbortSignal | undefined>();
    const siblingReleases: (() => void)[] = [];
    const fault = new Error(`fail-fast-probe:${failingNode}`);
    let markTargetRejected!: () => void;
    const targetRejected = new Promise<void>((resolve) => {
      markTargetRejected = resolve;
    });
    let settled = false;
    let outcome:
      | { readonly error: unknown; readonly rejected: true }
      | { readonly rejected: false }
      | undefined;
    let abortedSnapshot = new Map<T, boolean>();

    const running = Promise.resolve()
      .then(() =>
        runOnce(async (node, signal) => {
          if (signal !== undefined || !entered.has(node)) {
            entered.set(node, signal);
          }
          if (node === failingNode) {
            await flushQuiescence(1);
            markTargetRejected();
            throw fault;
          }
          if (signal?.aborted) {
            throw signal.reason ?? new Error(`aborted:${node}`);
          }
          await new Promise<void>((resolve, reject) => {
            const onAbort = () => {
              reject(signal?.reason ?? new Error(`aborted:${node}`));
            };
            signal?.addEventListener("abort", onAbort, { once: true });
            siblingReleases.push(() => {
              signal?.removeEventListener("abort", onAbort);
              resolve();
            });
          });
        }, failingNode),
      )
      .then(
        () => {
          settled = true;
          outcome = { rejected: false };
        },
        (error: unknown) => {
          settled = true;
          outcome = { error, rejected: true };
          abortedSnapshot = new Map(
            [...entered.entries()]
              .filter(([node]) => node !== failingNode)
              .map(([node, sig]) => [node, sig?.aborted === true]),
          );
        },
      );

    try {
      await Promise.race([targetRejected, running]);
      await flushQuiescence(6);
      if (!settled) {
        const started = [...entered.keys()].join(", ");
        throw new Error(
          `assertFailFastCancellation: outer run hung when "${failingNode}" failed (entered: ${started}).`,
        );
      }
      if (outcome?.rejected === true && !errorHasCause(outcome.error, fault)) {
        throw outcome.error;
      }
      if (!entered.has(failingNode)) {
        throw new Error(
          `assertFailFastCancellation: failing node "${failingNode}" was never entered.`,
        );
      }
      if (outcome?.rejected !== true) {
        throw new Error(
          `assertFailFastCancellation: outer run resolved instead of rejecting when "${failingNode}" failed.`,
        );
      }
      const siblings = [...entered.entries()].filter(([node]) => node !== failingNode);
      if (nodes.length > 1 && siblings.length === 0) {
        throw new Error(
          `assertFailFastCancellation: no sibling nodes started before "${failingNode}" failed.`,
        );
      }
      for (const [sibling, signal] of siblings) {
        if (signal === undefined) {
          throw new Error(
            `assertFailFastCancellation: sibling "${sibling}" did not receive an AbortSignal when "${failingNode}" failed.`,
          );
        }
        if (signal.aborted !== true || abortedSnapshot.get(sibling) !== true) {
          throw new Error(
            `assertFailFastCancellation: sibling "${sibling}" was not aborted when "${failingNode}" failed.`,
          );
        }
      }
    } finally {
      for (const release of siblingReleases) release();
      await running;
    }
  }
}

export interface WaveTracker {
  readonly waves: readonly (readonly string[])[];
  record<T>(label: string, perform: () => Promise<T> | T): Promise<T>;
  reset(): void;
  totalCalls(): number;
  formatTrace(): string;
}

export function createWaveTracker(): WaveTracker {
  const waves: string[][] = [];
  let gate: Promise<void> | undefined;
  return {
    waves,
    async record<T>(label: string, perform: () => Promise<T> | T): Promise<T> {
      if (gate === undefined) {
        waves.push([]);
        gate = new Promise<void>((resolve) => {
          nextMacrotask(() => {
            gate = undefined;
            resolve();
          });
        });
      }
      waves.at(-1)!.push(label);
      await gate;
      return await perform();
    },
    reset: () => {
      waves.length = 0;
    },
    totalCalls: () => waves.reduce((sum, ops) => sum + ops.length, 0),
    formatTrace: () => waves.map((ops, i) => `Wave ${i + 1}: ${ops.join(" | ")}`).join("\n"),
  };
}

export interface VirtualSpan {
  readonly end: number;
  readonly name: string;
  readonly start: number;
}

export class VirtualClock {
  #now = 0;
  #order = 0;
  readonly #queue: { readonly at: number; readonly order: number; readonly resolve: () => void }[] =
    [];
  readonly #spans: VirtualSpan[] = [];

  get now(): number {
    return this.#now;
  }

  get spans(): readonly VirtualSpan[] {
    return this.#spans;
  }

  work(name: string, duration: number): Promise<void> {
    if (!Number.isFinite(duration) || duration < 0) {
      throw new RangeError(`VirtualClock duration must be finite and non-negative: ${duration}`);
    }
    const start = this.#now;
    const end = start + duration;
    return new Promise<void>((resolve) => {
      this.#queue.push({
        at: end,
        order: this.#order++,
        resolve: () => {
          this.#spans.push({ end, name, start });
          resolve();
        },
      });
    });
  }

  async drive<T>(promise: Promise<T>): Promise<T> {
    let settled = false;
    let value!: T;
    let failure: { readonly error: unknown } | undefined;
    const tracked = promise.then(
      (v) => {
        settled = true;
        value = v;
      },
      (error: unknown) => {
        settled = true;
        failure = { error };
      },
    );
    while (!settled) {
      await flushQuiescence();
      if (settled) break;
      if (this.#queue.length === 0) throw new Error("VirtualClock stalled with no queued work.");
      const nextAt = Math.min(...this.#queue.map((item) => item.at));
      this.#now = nextAt;
      const due = this.#queue.filter((item) => item.at <= nextAt).sort((a, b) => a.order - b.order);
      for (let i = this.#queue.length - 1; i >= 0; i -= 1) {
        if (this.#queue[i]!.at <= nextAt) this.#queue.splice(i, 1);
      }
      for (const task of due) task.resolve();
    }
    await tracked;
    if (failure !== undefined) throw failure.error;
    return value;
  }

  formatTimeline(): string {
    return this.#spans.map((s) => `${s.name} [${s.start}..${s.end}]`).join("\n");
  }
}
