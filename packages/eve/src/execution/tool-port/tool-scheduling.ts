import { runInReadOnlyState } from "#context/read-only-state.js";
import { hasStage, type HarnessStack } from "#definitions/harness/stack.js";
import type { SessionStore } from "#execution/core/step-session.js";
import { DefinitionFailedError } from "#shared/definition-error.js";
import { definedFields } from "#shared/objects.js";
import { isPlainObject } from "#shared/value-delta.js";
import type {
  HarnessDefinition,
  HarnessModelSnapshot,
  HarnessToolScheduleContext,
  InternalHarnessDefinition,
  LengthCallAdmissionResult,
  ScheduledToolCallInput,
  ToolCallScheduleDirective,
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

function invalidSchedule(layer: string, message: string): never {
  throw new DefinitionFailedError(layer, `Harness "${layer}" scheduleToolCalls: ${message}`);
}

function applyScheduleLayer(
  merged: Map<string, ToolCallScheduleDirective>,
  calls: readonly ScheduledToolCallInput[],
  result: unknown,
  label: string,
): void {
  const apply = (id: string, directive: unknown) => {
    if (directive === undefined) return;
    if (
      !isPlainObject(directive) ||
      Object.keys(directive).some((key) => key !== "eager" && key !== "lock")
    ) {
      invalidSchedule(
        label,
        `directive for call "${id}" must be an object with only "eager" and "lock" fields.`,
      );
    }
    const { eager, lock } = directive;
    if (eager !== undefined && typeof eager !== "boolean") {
      invalidSchedule(label, `"eager" for call "${id}" must be a boolean.`);
    }
    if (lock !== undefined && typeof lock !== "string") {
      invalidSchedule(label, `"lock" for call "${id}" must be a string.`);
    }
    const below = merged.get(id);
    merged.set(id, definedFields({ eager: eager ?? below?.eager, lock: lock ?? below?.lock }));
  };
  if (Array.isArray(result)) {
    if (result.length > calls.length) invalidSchedule(label, "more directives than tool calls.");
    for (let i = 0; i < result.length; i += 1) {
      if (Object.hasOwn(result, i)) apply(calls[i]!.toolCallId, result[i]);
    }
  } else if (isPlainObject(result)) {
    const ids = new Set(calls.map((c) => c.toolCallId));
    for (const [id, directive] of Object.entries(result)) {
      if (!ids.has(id)) invalidSchedule(label, `unknown tool call ID "${id}".`);
      apply(id, directive);
    }
  } else {
    invalidSchedule(label, "return an array of directives or a record keyed by tool call ID.");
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
  const hooks = stack.layers.flatMap(({ definition, label }) =>
    definition?.scheduleToolCalls === undefined
      ? []
      : [{ fn: definition.scheduleToolCalls, label }],
  );
  if (!hooks.length) return undefined;
  const merged = new Map<string, ToolCallScheduleDirective>();
  const run = (fn: NonNullable<HarnessDefinition["scheduleToolCalls"]>) =>
    runInReadOnlyState(() => fn(ctx, calls), "scheduleToolCalls");
  for (let i = hooks.length - 1; i >= 0; i -= 1) {
    const { fn, label } = hooks[i]!;
    const raw = run(fn);
    if (raw && typeof raw === "object" && "then" in raw && typeof raw.then === "function") {
      return (async () => {
        applyScheduleLayer(merged, calls, await raw, label);
        for (let j = i - 1; j >= 0; j -= 1) {
          const hook = hooks[j]!;
          applyScheduleLayer(merged, calls, await run(hook.fn), hook.label);
        }
        return merged.size ? merged : undefined;
      })();
    }
    applyScheduleLayer(merged, calls, raw, label);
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
