import { runInReadOnlyState } from "#context/read-only-state.js";
import { hasStage, type HarnessStack } from "#definitions/harness/stack.js";
import type { SessionStore } from "#execution/core/step-session.js";
import type {
  HarnessModelSnapshot,
  HarnessToolScheduleContext,
  InternalHarnessDefinition,
  LengthCallAdmissionResult,
  ScheduledToolCallInput,
  ToolCallScheduleDirective,
  ToolCallScheduleResult,
} from "#shared/harness-definition.js";

export interface LockQueue {
  run<T>(lock: string | undefined, fn: () => Promise<T>): Promise<T>;
}

export function createLockQueue(): LockQueue {
  const tails = new Map<string, Promise<void>>();
  return {
    async run<T>(lock: string | undefined, fn: () => Promise<T>): Promise<T> {
      if (lock === undefined || lock === "") return await fn();
      const previous = tails.get(lock) ?? Promise.resolve();
      let release!: () => void;
      const current = new Promise<void>((resolve) => {
        release = resolve;
      });
      const tail = previous.then(() => current);
      tails.set(lock, tail);
      await previous;
      try {
        return await fn();
      } finally {
        release();
        if (tails.get(lock) === tail) tails.delete(lock);
      }
    },
  };
}

export function hasToolScheduleHook(stack: HarnessStack): boolean {
  return hasStage(stack, "scheduleToolCalls");
}

export function hasLengthAdmissionHook(stack: HarnessStack): boolean {
  return hasStage(stack, "admitLengthCalls");
}

function deepFreeze<T>(value: T): T {
  if (value === null || typeof value !== "object") return value;
  Object.freeze(value);
  for (const child of Object.values(value as Record<string, unknown>)) {
    if (child !== null && typeof child === "object" && !Object.isFrozen(child)) {
      deepFreeze(child);
    }
  }
  return value;
}

export function buildToolScheduleContext(
  store: Pick<SessionStore, "position" | "session">,
  model: HarnessModelSnapshot | undefined,
): HarnessToolScheduleContext {
  const session = store.session();
  const position = store.position();
  const rawState = session.state;
  const state =
    rawState !== undefined && typeof rawState === "object" && rawState !== null
      ? deepFreeze(structuredClone(rawState as Record<string, unknown>))
      : Object.freeze({});
  return {
    model,
    session: {
      id: session.sessionId,
      ...(position.turnId !== undefined && { turnId: position.turnId }),
    },
    state,
    step: position.stepIndex,
  };
}

function scheduleHooksOf(
  stack: HarnessStack,
): readonly NonNullable<InternalHarnessDefinition["scheduleToolCalls"]>[] {
  const hooks: NonNullable<InternalHarnessDefinition["scheduleToolCalls"]>[] = [];
  for (const layer of stack.layers) {
    const fn = (layer.definition as InternalHarnessDefinition | undefined)?.scheduleToolCalls;
    if (fn !== undefined) hooks.push(fn);
  }
  return hooks;
}

function admitLengthHookOf(
  stack: HarnessStack,
): NonNullable<InternalHarnessDefinition["admitLengthCalls"]> | undefined {
  for (const layer of stack.layers) {
    const fn = (layer.definition as InternalHarnessDefinition | undefined)?.admitLengthCalls;
    if (fn !== undefined) return fn;
  }
  return undefined;
}

function mergeDirective(
  base: ToolCallScheduleDirective | undefined,
  override: ToolCallScheduleDirective | undefined,
): ToolCallScheduleDirective | undefined {
  if (override === undefined) return base;
  if (base === undefined) return override;
  const lock = override.lock !== undefined ? override.lock : base.lock;
  const eager = override.eager !== undefined ? override.eager : base.eager;
  return {
    ...(lock !== undefined && { lock }),
    ...(eager !== undefined && { eager }),
  };
}

function normalizeScheduleResult(
  calls: readonly ScheduledToolCallInput[],
  result: ToolCallScheduleResult | undefined,
): ReadonlyMap<string, ToolCallScheduleDirective> {
  const out = new Map<string, ToolCallScheduleDirective>();
  if (result === undefined || result === null) return out;
  if (Array.isArray(result)) {
    for (let i = 0; i < calls.length && i < result.length; i += 1) {
      const directive = result[i];
      if (directive !== undefined) out.set(calls[i]!.toolCallId, directive);
    }
    return out;
  }
  const record = result as Readonly<Record<string, ToolCallScheduleDirective | undefined>>;
  for (const call of calls) {
    const directive = record[call.toolCallId];
    if (directive !== undefined) out.set(call.toolCallId, directive);
  }
  return out;
}

function isPromiseLike<T>(value: T | Promise<T>): value is Promise<T> {
  return (
    typeof value === "object" &&
    value !== null &&
    "then" in value &&
    typeof (value as { readonly then?: unknown }).then === "function"
  );
}

export async function resolveToolCallSchedule(
  stack: HarnessStack,
  ctx: HarnessToolScheduleContext,
  calls: readonly ScheduledToolCallInput[],
): Promise<ReadonlyMap<string, ToolCallScheduleDirective> | undefined> {
  if (calls.length === 0 || !hasToolScheduleHook(stack)) return undefined;
  const hooks = scheduleHooksOf(stack);
  if (hooks.length === 0) return undefined;
  const merged = new Map<string, ToolCallScheduleDirective>();
  for (let i = hooks.length - 1; i >= 0; i -= 1) {
    const result = await runInReadOnlyState(
      () => Promise.resolve(hooks[i]!(ctx, calls)),
      "scheduleToolCalls",
    );
    const layerMap = normalizeScheduleResult(calls, result);
    for (const [callId, directive] of layerMap) {
      const combined = mergeDirective(merged.get(callId), directive);
      if (combined !== undefined) merged.set(callId, combined);
    }
  }
  return merged.size > 0 ? merged : undefined;
}

export function resolveSingleToolCallDirective(
  stack: HarnessStack,
  ctx: HarnessToolScheduleContext,
  calls: readonly ScheduledToolCallInput[],
):
  | ReadonlyMap<string, ToolCallScheduleDirective>
  | undefined
  | Promise<ReadonlyMap<string, ToolCallScheduleDirective> | undefined> {
  if (calls.length === 0 || !hasToolScheduleHook(stack)) return undefined;
  const hooks = scheduleHooksOf(stack);
  if (hooks.length === 0) return undefined;
  const merged = new Map<string, ToolCallScheduleDirective>();
  const applyLayer = (result: ToolCallScheduleResult): void => {
    const layerMap = normalizeScheduleResult(calls, result);
    for (const [callId, directive] of layerMap) {
      const combined = mergeDirective(merged.get(callId), directive);
      if (combined !== undefined) merged.set(callId, combined);
    }
  };
  for (let i = hooks.length - 1; i >= 0; i -= 1) {
    const raw = runInReadOnlyState(() => hooks[i]!(ctx, calls), "scheduleToolCalls");
    if (isPromiseLike(raw)) {
      return (async () => {
        applyLayer(await raw);
        for (let j = i - 1; j >= 0; j -= 1) {
          const next = await runInReadOnlyState(
            () => Promise.resolve(hooks[j]!(ctx, calls)),
            "scheduleToolCalls",
          );
          applyLayer(next);
        }
        return merged.size > 0 ? merged : undefined;
      })();
    }
    applyLayer(raw);
  }
  return merged.size > 0 ? merged : undefined;
}

export async function resolveAdmittedLengthCalls(
  stack: HarnessStack,
  ctx: HarnessToolScheduleContext,
  completeCalls: readonly ScheduledToolCallInput[],
): Promise<ReadonlySet<string>> {
  if (completeCalls.length === 0 || !hasLengthAdmissionHook(stack)) return new Set();
  const hook = admitLengthHookOf(stack);
  if (hook === undefined) return new Set();
  const decision: LengthCallAdmissionResult = await runInReadOnlyState(
    () => Promise.resolve(hook(ctx, completeCalls)),
    "admitLengthCalls",
  );
  if (decision === true) {
    return new Set(completeCalls.map((call) => call.toolCallId));
  }
  if (decision === false || !Array.isArray(decision)) {
    return new Set();
  }
  const available = new Set(completeCalls.map((call) => call.toolCallId));
  const admitted = new Set<string>();
  for (const id of decision) {
    if (typeof id === "string" && available.has(id)) admitted.add(id);
  }
  return admitted;
}
