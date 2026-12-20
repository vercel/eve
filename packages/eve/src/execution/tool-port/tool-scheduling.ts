import { runInReadOnlyState } from "#context/read-only-state.js";
import { hasStage, type HarnessStack } from "#definitions/harness/stack.js";
import type { SessionStore } from "#execution/core/step-session.js";
import { definedFields } from "#shared/objects.js";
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
      if (!lock) return await fn();
      const previous = tails.get(lock) ?? Promise.resolve();
      const current = Promise.withResolvers<void>();
      const tail = previous.then(() => current.promise);
      tails.set(lock, tail);
      await previous;
      try {
        return await fn();
      } finally {
        current.resolve();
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
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value)) deepFreeze(child);
  }
  return value;
}

export function buildToolScheduleContext(
  store: Pick<SessionStore, "position" | "session">,
  model: HarnessModelSnapshot | undefined,
): HarnessToolScheduleContext {
  const raw = store.session().state;
  const { stepIndex, turnId } = store.position();
  return {
    model,
    session: { id: store.session().sessionId, ...(turnId !== undefined && { turnId }) },
    state:
      raw && typeof raw === "object"
        ? deepFreeze(structuredClone(raw as Record<string, unknown>))
        : Object.freeze({}),
    step: stepIndex,
  };
}

function applyScheduleLayer(
  merged: Map<string, ToolCallScheduleDirective>,
  calls: readonly ScheduledToolCallInput[],
  result: ToolCallScheduleResult | undefined,
): void {
  if (!result) return;
  const list = Array.isArray(result) ? result : undefined;
  for (let i = 0; i < calls.length; i += 1) {
    const id = calls[i]!.toolCallId;
    const d = list
      ? list[i]
      : (result as Readonly<Record<string, ToolCallScheduleDirective | undefined>>)[id];
    if (!d) continue;
    const b = merged.get(id);
    merged.set(id, b ? definedFields({ eager: d.eager ?? b.eager, lock: d.lock ?? b.lock }) : d);
  }
}

export async function resolveToolCallSchedule(
  stack: HarnessStack,
  ctx: HarnessToolScheduleContext,
  calls: readonly ScheduledToolCallInput[],
): Promise<ReadonlyMap<string, ToolCallScheduleDirective> | undefined> {
  return await resolveSingleToolCallDirective(stack, ctx, calls);
}

export async function scheduleBatchIfConfigured(
  stack: HarnessStack | undefined,
  store: Pick<SessionStore, "position" | "session">,
  calls: readonly {
    readonly callId?: string;
    readonly input: unknown;
    readonly toolCallId?: string;
    readonly toolName: string;
  }[],
  model?: HarnessModelSnapshot,
): Promise<ReadonlyMap<string, ToolCallScheduleDirective> | undefined> {
  if (!stack || !calls.length || !hasToolScheduleHook(stack)) return undefined;
  return await resolveSingleToolCallDirective(
    stack,
    buildToolScheduleContext(store, model),
    calls.map((c) => ({
      input: c.input,
      toolCallId: c.toolCallId ?? c.callId ?? "",
      toolName: c.toolName,
    })),
  );
}

export function resolveSingleToolCallDirective(
  stack: HarnessStack,
  ctx: HarnessToolScheduleContext,
  calls: readonly ScheduledToolCallInput[],
):
  | ReadonlyMap<string, ToolCallScheduleDirective>
  | undefined
  | Promise<ReadonlyMap<string, ToolCallScheduleDirective> | undefined> {
  if (!calls.length || !hasToolScheduleHook(stack)) return undefined;
  const hooks = stack.layers
    .map((l) => (l.definition as InternalHarnessDefinition | undefined)?.scheduleToolCalls)
    .filter((fn): fn is NonNullable<InternalHarnessDefinition["scheduleToolCalls"]> => !!fn);
  if (!hooks.length) return undefined;
  const merged = new Map<string, ToolCallScheduleDirective>();
  const run = (fn: (typeof hooks)[number]) =>
    runInReadOnlyState(() => fn(ctx, calls), "scheduleToolCalls");
  for (let i = hooks.length - 1; i >= 0; i -= 1) {
    const raw = run(hooks[i]!);
    if (raw && typeof raw === "object" && "then" in raw && typeof raw.then === "function") {
      return (async () => {
        applyScheduleLayer(merged, calls, await raw);
        for (let j = i - 1; j >= 0; j -= 1) applyScheduleLayer(merged, calls, await run(hooks[j]!));
        return merged.size ? merged : undefined;
      })();
    }
    applyScheduleLayer(merged, calls, raw as ToolCallScheduleResult);
  }
  return merged.size ? merged : undefined;
}

export async function resolveAdmittedLengthCalls(
  stack: HarnessStack,
  ctx: HarnessToolScheduleContext,
  completeCalls: readonly ScheduledToolCallInput[],
): Promise<ReadonlySet<string>> {
  if (!completeCalls.length || !hasLengthAdmissionHook(stack)) return new Set();
  const hook = stack.layers
    .map((l) => (l.definition as InternalHarnessDefinition | undefined)?.admitLengthCalls)
    .find(Boolean);
  if (!hook) return new Set();
  const decision: LengthCallAdmissionResult = await runInReadOnlyState(
    () => hook(ctx, completeCalls),
    "admitLengthCalls",
  );
  const all = new Set(completeCalls.map((c) => c.toolCallId));
  if (decision === true) return all;
  return Array.isArray(decision)
    ? new Set(decision.filter((id): id is string => typeof id === "string" && all.has(id)))
    : new Set();
}
