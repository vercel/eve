import type { InstrumentationRuntime } from "#instrumentation/runtime.js";
import { processApp } from "#runtime/app.js";

export function registerInstrumentationRuntime(
  runtime: InstrumentationRuntime,
): InstrumentationRuntime {
  const state = processApp().instrumentation;
  const existing = state.runtime;
  if (existing !== undefined) {
    existing.otelSettings = runtime.otelSettings;
    return existing;
  }
  state.runtime = runtime;
  return runtime;
}

export function getInstrumentationRuntime(): InstrumentationRuntime | undefined {
  return processApp().instrumentation.runtime;
}
