import { ContextKey } from "#context/key.js";
import { type AlsContext, loadContext } from "#context/container.js";
import {
  activeStagedStateWrites,
  isInReadOnlyState,
  readOnlyStateStage,
  STAGED_STATE_UNSET,
  type StagedStateEntry,
  type StagedStateWrites,
} from "#context/read-only-state.js";
import { isInWorkflowStep } from "#context/workflow-step.js";
import { snapshotValue } from "#shared/value-delta.js";

/**
 * Typed handle returned by {@link defineState}. Reads and updates a
 * named context slot.
 *
 * All operations require an active eve context (ALS scope) and throw
 * when called outside one.
 */
export interface StateHandle<T> {
  /** Read the current value. Returns `initial()` on first access within a context. */
  get(): T;
  /** Update the value with a function that receives the current value. */
  update(fn: (current: T) => T): void;
}

const RESERVED_STATE_NAME_PREFIXES = ["eve.", "eve:mount."] as const;

/**
 * Creates a typed, named state slot backed by a durable `ContextKey`.
 * `initial()` produces the value on first access within a context.
 *
 * Names starting with `"eve."` or `"eve:mount."` are reserved for framework
 * context keys; using either prefix throws.
 *
 * All operations require an active eve context. Calling `get()` or
 * `update()` outside of tools, hooks, or other framework-managed code
 * throws. They also throw inside a workflow tool's `"use step"` function:
 * return the value from the workflow tool and update state in a `call.settled` hook.
 *
 * State is durable: values survive across workflow step boundaries.
 * To reset per-turn, call `update(() => freshValue)` in a lifecycle
 * hook.
 *
 * ```ts
 * const budget = defineState("my-agent.budget", () => ({ count: 0, cap: 25 }));
 *
 * // In a tool or hook:
 * budget.update((s) => ({ ...s, count: s.count + 1 }));
 * const current = budget.get();
 * ```
 */
export function defineState<T>(name: string, initial: () => T): StateHandle<T> {
  const reserved = RESERVED_STATE_NAME_PREFIXES.find((prefix) => name.startsWith(prefix));
  if (reserved !== undefined) {
    throw new Error(
      `defineState() name "${name}" uses the reserved "${reserved}" prefix. Use an application-owned namespace instead.`,
    );
  }
  return createStateHandle(name, initial);
}

export function defineMountedState<T>(
  mountId: string,
  name: string,
  initial: () => T,
): StateHandle<T> {
  return createStateHandle(mountedStateKeyName(mountId, name), initial);
}

export function mountedStateKeyName(mountId: string, name: string): string {
  return `eve:mount.v1:${encodeURIComponent(mountId)}:${encodeURIComponent(name)}`;
}

function createStateHandle<T>(name: string, initial: () => T): StateHandle<T> {
  const key = new ContextKey<T>(name, { persistence: "durable" });

  return {
    get(): T {
      const ctx = loadStateContext();
      if (isInReadOnlyState()) {
        return ctx.has(key) ? snapshotValue(ctx.require(key)) : initial();
      }
      const staged = activeStagedStateWrites();
      if (staged !== undefined) {
        const entry = staged.get(key.name);
        if (entry !== undefined) return entry.view as T;
        if (ctx.has(key)) return snapshotValue(ctx.require(key));
        const value = initial();
        staged.set(key.name, {
          base: STAGED_STATE_UNSET,
          initialized: { value },
          key: key as ContextKey<unknown>,
          updates: [],
          view: value,
        });
        return value;
      }
      return editableState(ctx, key, initial);
    },

    update(fn: (current: T) => T): void {
      const stage = readOnlyStateStage();
      if (stage !== undefined) {
        throw new Error(
          stage === "on"
            ? "defineState() update() is unavailable inside defineHarness({ on }) event handlers. Event handlers are read-only observers; update state inside tools or harness hooks instead."
            : `defineState() update() is unavailable inside defineHarness({ ${stage} }). This stage is read-only; update state inside tools, turnContext, compact, call, or next instead.`,
        );
      }
      const ctx = loadStateContext();
      const staged = activeStagedStateWrites();
      if (staged !== undefined) {
        const entry = ensureStagedEntry(ctx, staged, key, initial);
        const next = fn(snapshotValue(entry.view as T));
        entry.updates.push(fn as (current: unknown) => unknown);
        entry.view = next;
        return;
      }
      const current = editableState(ctx, key, initial);
      ctx.set(key, fn(current));
    },
  };
}

function ensureStagedEntry<T>(
  ctx: AlsContext,
  staged: StagedStateWrites,
  key: ContextKey<T>,
  initial: () => T,
): StagedStateEntry {
  const existing = staged.get(key.name);
  if (existing !== undefined) return existing;
  if (ctx.has(key)) {
    const base = ctx.require(key);
    const entry: StagedStateEntry = {
      base: snapshotValue(base),
      key: key as ContextKey<unknown>,
      updates: [],
      view: snapshotValue(base),
    };
    staged.set(key.name, entry);
    return entry;
  }
  const value = initial();
  const entry: StagedStateEntry = {
    base: STAGED_STATE_UNSET,
    initialized: { value },
    key: key as ContextKey<unknown>,
    updates: [],
    view: value,
  };
  staged.set(key.name, entry);
  return entry;
}

function editableState<T>(ctx: AlsContext, key: ContextKey<T>, initial: () => T): T {
  const current = ctx.ensure(key, initial);
  return current !== null && typeof current === "object" && Object.isFrozen(current)
    ? ctx.set(key, snapshotValue(current))
    : current;
}

function loadStateContext(): AlsContext {
  if (isInWorkflowStep()) {
    throw Object.assign(
      new Error(
        'defineState() get() and update() are unavailable inside a "use step" function. ' +
          "State belongs to the calling session, and the step runs in the workflow tool's own run, so eve can't read or save it there. " +
          'Return the value from the tool, then update state in a "call.settled" hook that reads the output from call(ctx.view, event.data.callId).',
      ),
      { fatal: true },
    );
  }
  return loadContext();
}
