import type { InstrumentationRuntime } from "#instrumentation/runtime.js";
import { processApp } from "#runtime/app.js";

const REALM_KEYS = [Symbol.for("eve.app")] as const;

export function resetTestRealm(): void {
  for (const key of REALM_KEYS) {
    delete (globalThis as Record<symbol, unknown>)[key];
  }
}

export function resetTestInstrumentation(): void {
  const { instrumentation } = processApp();
  instrumentation.runtime = undefined;
  instrumentation.setup = undefined;
  instrumentation.providers.clear();
}

export function setTestInstrumentationRuntime(
  runtime: InstrumentationRuntime | undefined,
): () => void {
  const { instrumentation } = processApp();
  const previous = instrumentation.runtime;
  instrumentation.runtime = runtime;
  return () => {
    instrumentation.runtime = previous;
  };
}

resetTestRealm();
