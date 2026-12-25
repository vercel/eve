import {
  type AlsContext,
  contextScopeValue,
  hasNativeAsyncContext,
  withContextScopeValue,
} from "#context/container.js";
import type { ContextKey } from "#context/key.js";

const READ_ONLY_STATE = Symbol.for("eve.readOnlyState");
const STAGED_STATE_WRITES = Symbol.for("eve.stagedStateWrites");

export type StagedStateWrites = Map<
  string,
  { readonly key: ContextKey<unknown>; readonly value: unknown }
>;

function readScope<T>(key: symbol): T | undefined {
  return contextScopeValue(key) as T | undefined;
}

function withScope<T>(key: symbol, value: unknown, fn: () => T): T {
  return withContextScopeValue(key, value, fn);
}

export function runInReadOnlyState<T>(fn: () => T, stage: string | null = "on"): T {
  return withScope(READ_ONLY_STATE, stage, fn);
}

export function runOutsideReadOnlyState<T>(fn: () => T): T {
  if (!hasNativeAsyncContext) return fn();
  return runInReadOnlyState(fn, null);
}

export function readOnlyStateStage(): string | undefined {
  const value = readScope<unknown>(READ_ONLY_STATE);
  return typeof value === "string" ? value : undefined;
}

export function isInReadOnlyState(): boolean {
  return readOnlyStateStage() !== undefined;
}

export function createStagedStateWrites(): StagedStateWrites {
  return new Map();
}

export function runWithStagedState<T>(writes: StagedStateWrites, fn: () => T): T {
  if (!hasNativeAsyncContext) return fn();
  return withScope(STAGED_STATE_WRITES, writes, fn);
}

export function activeStagedStateWrites(): StagedStateWrites | undefined {
  return readScope<StagedStateWrites>(STAGED_STATE_WRITES);
}

export function commitStagedState(ctx: AlsContext, writes: StagedStateWrites): void {
  for (const { key, value } of writes.values()) {
    ctx.set(key, value);
  }
}
