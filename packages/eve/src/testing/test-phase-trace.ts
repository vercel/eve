import { onTestFailed, onTestFinished } from "vitest";

export function traceTestPhases(label: string, testSignal: AbortSignal) {
  const start = performance.now();
  const inFlight = new Map<symbol, { phase: string; startedMs: number }>();
  const recent: { phase: string; elapsedMs: number }[] = [];
  const now = () => Math.round(performance.now() - start);
  const atAbort: Record<string, ReturnType<typeof snapshot>> = {};

  function mark(phase: string) {
    if (recent.length === 16) recent.shift();
    recent.push({ phase, elapsedMs: now() });
  }

  function snapshot() {
    const elapsedMs = now();
    const activeResources: Record<string, number> = {};
    for (const type of process.getActiveResourcesInfo()) {
      activeResources[type] = (activeResources[type] ?? 0) + 1;
    }
    return {
      elapsedMs,
      inFlight: [...inFlight.values()].map(({ phase, startedMs }) => ({
        phase,
        elapsedMs: elapsedMs - startedMs,
      })),
      recent: [...recent],
      activeResources,
    };
  }

  function snapshotOnAbort(signal: AbortSignal, phase: string): () => void {
    const capture = () => {
      atAbort[phase] = snapshot();
      mark(phase);
    };
    if (signal.aborted) capture();
    else signal.addEventListener("abort", capture, { once: true });
    return () => signal.removeEventListener("abort", capture);
  }

  onTestFinished(snapshotOnAbort(testSignal, "test deadline"));
  onTestFailed(() => {
    console.warn(
      `[${label}] test phase trace ${JSON.stringify({ atAbort, atFailure: snapshot() })}`,
    );
  });

  return {
    mark,
    async run<T>(phase: string, task: () => T | PromiseLike<T>): Promise<T> {
      const id = Symbol();
      inFlight.set(id, { phase, startedMs: now() });
      mark(`${phase}:start`);
      try {
        const result = await task();
        mark(`${phase}:done`);
        return result;
      } catch (error) {
        mark(`${phase}:error`);
        throw error;
      } finally {
        inFlight.delete(id);
      }
    },
    snapshotOnAbort,
  };
}
