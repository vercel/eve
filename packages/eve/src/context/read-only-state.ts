import {
  type AlsContext,
  contextScopeValue,
  hasNativeAsyncContext,
  withContextScopeValue,
} from "#context/container.js";
import type { ContextKey } from "#context/key.js";
import { snapshotValue } from "#shared/value-delta.js";

const READ_ONLY_STATE = Symbol.for("eve.readOnlyState");
const STAGED_STATE_WRITES = Symbol.for("eve.stagedStateWrites");

export const STAGED_STATE_UNSET = Symbol("eve.stagedStateUnset");

export interface StagedStateEntry {
  readonly base: unknown;
  initialized?: { readonly value: unknown };
  readonly key: ContextKey<unknown>;
  readonly updates: ((current: unknown) => unknown)[];
  view: unknown;
}

export type StagedStateWrites = Map<string, StagedStateEntry>;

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
  for (const entry of writes.values()) {
    if (entry.updates.length === 0) {
      if (!ctx.has(entry.key) && entry.initialized !== undefined) {
        ctx.set(entry.key, entry.initialized.value);
      }
      continue;
    }
    const baseUnchanged =
      entry.base === STAGED_STATE_UNSET
        ? !ctx.has(entry.key)
        : ctx.has(entry.key) && ctx.require(entry.key) === entry.base;
    if (baseUnchanged) {
      ctx.set(entry.key, entry.view);
      continue;
    }
    let current = ctx.has(entry.key)
      ? snapshotValue(ctx.require(entry.key))
      : entry.initialized!.value;
    for (const fn of entry.updates) {
      current = fn(current);
    }
    ctx.set(entry.key, current);
  }
}
