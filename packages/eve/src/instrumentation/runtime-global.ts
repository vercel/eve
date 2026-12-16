import type { InstrumentationRuntime } from "#instrumentation/runtime.js";

const INSTRUMENTATION_RUNTIME_KEY = Symbol.for("eve.instrumentation-runtime");
const store = globalThis as { [INSTRUMENTATION_RUNTIME_KEY]?: InstrumentationRuntime };

export function registerInstrumentationRuntime(
  runtime: InstrumentationRuntime,
): InstrumentationRuntime {
  const existing = store[INSTRUMENTATION_RUNTIME_KEY];
  if (existing !== undefined) {
    existing.otelSettings = runtime.otelSettings;
    return existing;
  }
  store[INSTRUMENTATION_RUNTIME_KEY] = runtime;
  return runtime;
}

export function getInstrumentationRuntime(): InstrumentationRuntime | undefined {
  return store[INSTRUMENTATION_RUNTIME_KEY];
}
