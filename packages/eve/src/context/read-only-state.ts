import {
  contextScopeValue,
  hasNativeAsyncContext,
  withContextScopeValue,
} from "#context/container.js";

const READ_ONLY_STATE = Symbol.for("eve.readOnlyState");
const fallbackStageStack: Array<{ readonly stage: string | null }> = [];

function runWithFallbackStage<T>(stage: string | null, fn: () => T): T {
  const entry = { stage };
  fallbackStageStack.push(entry);
  const pop = () => {
    const index = fallbackStageStack.lastIndexOf(entry);
    if (index !== -1) fallbackStageStack.splice(index, 1);
  };
  let isAsync = false;
  try {
    const result = fn();
    if (result instanceof Promise) {
      isAsync = true;
      return result.finally(pop) as T;
    }
    return result;
  } finally {
    if (!isAsync) pop();
  }
}

export function runInReadOnlyState<T>(fn: () => T, stage: string | null = "on"): T {
  if (!hasNativeAsyncContext) return runWithFallbackStage(stage, fn);
  return withContextScopeValue(READ_ONLY_STATE, stage, fn);
}

export function runOutsideReadOnlyState<T>(fn: () => Promise<T> | T): Promise<T> {
  if (hasNativeAsyncContext) {
    return runInReadOnlyState(() => Promise.resolve(fn()), null);
  }
  return Promise.resolve().then(() => runWithFallbackStage(null, fn));
}

export function readOnlyStateStage(): string | undefined {
  const value = hasNativeAsyncContext
    ? contextScopeValue(READ_ONLY_STATE)
    : fallbackStageStack.at(-1)?.stage;
  return typeof value === "string" ? value : undefined;
}

export function isInReadOnlyState(): boolean {
  return readOnlyStateStage() !== undefined;
}
