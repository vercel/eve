import { createScopeStorage } from "#context/scope-storage.js";
import {
  PORTABLE_TOOL_JOURNAL_VERSION,
  type AdvanceToolRunResult,
  type PortableStepEntry,
  type PortableStepOptions,
  type PortableToolContext,
  type PortableToolHandler,
  type PortableToolJournal,
  type PortableToolWakeEvent,
  type PortableWait,
} from "#execution/portable-tools/types.js";

class SuspendToolRunSignal extends Error {
  readonly wait: PortableWait;

  constructor(wait: PortableWait) {
    super(`Tool run suspended on ${wait.kind}:${wait.key}`);
    this.name = "SuspendToolRunSignal";
    this.wait = wait;
  }
}

class ContinueAsNewSignal extends Error {
  readonly nextInput: unknown;

  constructor(nextInput: unknown) {
    super("Tool run requested continueAsNew");
    this.name = "ContinueAsNewSignal";
    this.nextInput = nextInput;
  }
}

const activeStepScope = createScopeStorage<boolean>("eve.portable-tool-active-step");

function assertNotInsideStep(operation: string): void {
  if (activeStepScope.getStore() === true) {
    throw new Error(
      `Cannot call ctx.${operation}() inside ctx.step(). Call durable suspending primitives at the top level of execute(), outside ctx.step().`,
    );
  }
}

export function createInitialToolJournal(iteration = 0): PortableToolJournal {
  return {
    version: PORTABLE_TOOL_JOURNAL_VERSION,
    iteration,
    steps: {},
    sleepDeadlines: {},
    completedSleeps: {},
    resolvedHooks: {},
    resolvedAsks: {},
    resolvedAgents: {},
  };
}

export function applyToolWakeEvent(
  journal: PortableToolJournal,
  event: PortableToolWakeEvent,
): PortableToolJournal {
  switch (event.kind) {
    case "sleep.fired":
      return {
        ...journal,
        completedSleeps: { ...journal.completedSleeps, [event.key]: true },
      };
    case "retry.fired": {
      const existing = journal.steps[event.key];
      if (existing === undefined) return journal;
      if (event.attempt !== undefined && event.attempt !== existing.attempts) return journal;
      return {
        ...journal,
        steps: {
          ...journal.steps,
          [event.key]: { ...existing, nextRetryAt: undefined },
        },
      };
    }
    case "hook.received":
      return {
        ...journal,
        resolvedHooks: { ...journal.resolvedHooks, [event.key]: { value: event.payload } },
      };
    case "ask.answered":
      return {
        ...journal,
        resolvedAsks: { ...journal.resolvedAsks, [event.key]: { value: event.answer } },
      };
    case "agent.completed":
      return {
        ...journal,
        resolvedAgents: { ...journal.resolvedAgents, [event.key]: { value: event.output } },
      };
  }
}

export interface AdvanceToolRunInput<TInput, TOutput> {
  readonly handler: PortableToolHandler<TInput, TOutput>;
  readonly input: TInput;
  readonly journal?: PortableToolJournal;
  readonly signal?: AbortSignal;
  readonly now?: () => number;
}

export async function advanceToolRun<TInput, TOutput>(
  options: AdvanceToolRunInput<TInput, TOutput>,
): Promise<AdvanceToolRunResult<TOutput>> {
  const baseJournal = options.journal ?? createInitialToolJournal();
  const steps: Record<string, PortableStepEntry> = { ...baseJournal.steps };
  const sleepDeadlines: Record<string, number> = { ...baseJournal.sleepDeadlines };
  const inFlightSteps: Promise<unknown>[] = [];
  const now = options.now ?? (() => Date.now());
  const signal = options.signal ?? new AbortController().signal;

  const counters = new Map<string, number>();
  const nextKey = (namespace: string, label: string): string => {
    const id = `i${baseJournal.iteration}:${namespace}:${label}`;
    const count = (counters.get(id) ?? 0) + 1;
    counters.set(id, count);
    return `${id}#${count}`;
  };

  const snapshotJournal = (): PortableToolJournal => ({
    ...baseJournal,
    steps: { ...steps },
    sleepDeadlines: { ...sleepDeadlines },
  });

  const ctx: PortableToolContext = {
    signal,
    async step<T>(
      name: string,
      fn: () => Promise<T> | T,
      stepOptions?: PortableStepOptions,
    ): Promise<T> {
      if (activeStepScope.getStore() === true) {
        return await fn();
      }
      const key = nextKey("step", name);
      const existing = steps[key];
      if (existing?.status === "completed") {
        return existing.value as T;
      }
      if (existing?.status === "failed") {
        throw new Error(existing.errorMessage ?? `Step "${name}" failed.`);
      }
      if (
        existing?.status === "retrying" &&
        existing.nextRetryAt !== undefined &&
        now() < existing.nextRetryAt
      ) {
        throw new SuspendToolRunSignal({
          kind: "retry-step",
          key,
          wakeAt: existing.nextRetryAt,
          attempt: existing.attempts,
        });
      }
      const attempt = (existing?.attempts ?? 0) + 1;
      const maxRetries = stepOptions?.retries ?? 0;
      const backoffMs = stepOptions?.backoffMs ?? 1_000;
      const run = (async () => {
        try {
          const value = await activeStepScope.run(true, () => fn());
          steps[key] = { key, status: "completed", value, attempts: attempt };
          return value;
        } catch (caught) {
          if (caught instanceof SuspendToolRunSignal || caught instanceof ContinueAsNewSignal) {
            throw caught;
          }
          const error = caught instanceof Error ? caught : new Error(String(caught));
          if (attempt <= maxRetries) {
            const wakeAt = now() + backoffMs * attempt;
            steps[key] = {
              key,
              status: "retrying",
              errorMessage: error.message,
              attempts: attempt,
              nextRetryAt: wakeAt,
            };
            throw new SuspendToolRunSignal({
              kind: "retry-step",
              key,
              wakeAt,
              attempt,
            });
          }
          steps[key] = {
            key,
            status: "failed",
            errorMessage: error.message,
            attempts: attempt,
          };
          throw error;
        }
      })();
      inFlightSteps.push(run);
      return await run;
    },
    async sleep(ms: number): Promise<void> {
      assertNotInsideStep("sleep");
      const key = nextKey("sleep", String(ms));
      if (baseJournal.completedSleeps[key] === true) return;
      const wakeAt = sleepDeadlines[key] ?? now() + Math.max(0, ms);
      sleepDeadlines[key] = wakeAt;
      throw new SuspendToolRunSignal({
        kind: "sleep",
        key,
        wakeAt,
      });
    },
    async hook<T = unknown>(token: string): Promise<T> {
      assertNotInsideStep("hook");
      const key = nextKey("hook", token);
      if (Object.hasOwn(baseJournal.resolvedHooks, key)) {
        return baseJournal.resolvedHooks[key]!.value as T;
      }
      throw new SuspendToolRunSignal({
        kind: "hook",
        key,
        token,
      });
    },
    async ask<T = unknown>(request: unknown): Promise<T> {
      assertNotInsideStep("ask");
      const key = nextKey("ask", "prompt");
      if (Object.hasOwn(baseJournal.resolvedAsks, key)) {
        return baseJournal.resolvedAsks[key]!.value as T;
      }
      throw new SuspendToolRunSignal({
        kind: "ask",
        key,
        request,
      });
    },
    async agent<T = unknown>(request: unknown): Promise<T> {
      assertNotInsideStep("agent");
      const key = nextKey("agent", "call");
      if (Object.hasOwn(baseJournal.resolvedAgents, key)) {
        return baseJournal.resolvedAgents[key]!.value as T;
      }
      throw new SuspendToolRunSignal({
        kind: "agent",
        key,
        request,
      });
    },
    continueAsNew(nextInput: unknown): never {
      assertNotInsideStep("continueAsNew");
      throw new ContinueAsNewSignal(nextInput);
    },
  };

  try {
    const output = await options.handler(options.input, ctx);
    return { kind: "done", output, journal: snapshotJournal() };
  } catch (caught) {
    while (inFlightSteps.length > 0) {
      const batch = inFlightSteps.splice(0);
      await Promise.allSettled(batch);
    }
    if (caught instanceof SuspendToolRunSignal) {
      return { kind: "suspend", wait: caught.wait, journal: snapshotJournal() };
    }
    if (caught instanceof ContinueAsNewSignal) {
      return {
        kind: "continue-as-new",
        nextInput: caught.nextInput,
        journal: createInitialToolJournal(baseJournal.iteration + 1),
      };
    }
    const error = caught instanceof Error ? caught : new Error(String(caught));
    return { kind: "failed", error, journal: snapshotJournal() };
  }
}
