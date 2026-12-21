import {
  contextScopeValue,
  hasNativeAsyncContext,
  withContextScopeValue,
} from "#context/container.js";

const READ_ONLY_STATE = Symbol.for("eve.readOnlyState");

export function runInReadOnlyState<T>(fn: () => T, stage: string | null = "on"): T {
  return withContextScopeValue(READ_ONLY_STATE, stage, fn);
}

export function runOutsideReadOnlyState<T>(fn: () => T): T {
  if (!hasNativeAsyncContext) return fn();
  return runInReadOnlyState(fn, null);
}

export function readOnlyStateStage(): string | undefined {
  const value = contextScopeValue(READ_ONLY_STATE);
  return typeof value === "string" ? value : undefined;
}

export function isInReadOnlyState(): boolean {
  return readOnlyStateStage() !== undefined;
}
