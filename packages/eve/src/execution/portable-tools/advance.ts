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

export function createInitialToolJournal(iteration = 0): PortableToolJournal {
  return {
    version: PORTABLE_TOOL_JOURNAL_VERSION,
    iteration,
    steps: {},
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
    case "retry.fired":
      return journal;
    case "hook.received":
      return {
        ...journal,
        resolvedHooks: { ...journal.resolvedHooks, [event.key]: event.payload },
      };
    case "ask.answered":
      return {
        ...journal,
        resolvedAsks: { ...journal.resolvedAsks, [event.key]: event.answer },
      };
    case "agent.completed":
      return {
        ...journal,
        resolvedAgents: { ...journal.resolvedAgents, [event.key]: event.output },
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
  const now = options.now ?? (() => Date.now());
  const signal = options.signal ?? new AbortController().signal;

  const counters = new Map<string, number>();
  const nextKey = (namespace: string, label: string): string => {
    const id = `${namespace}:${label}`;
    const count = (counters.get(id) ?? 0) + 1;
    counters.set(id, count);
    return `${id}#${count}`;
  };

  const snapshotJournal = (): PortableToolJournal => ({
    ...baseJournal,
    steps: { ...steps },
  });

  const ctx: PortableToolContext = {
    signal,
    async step<T>(
      name: string,
      fn: () => Promise<T> | T,
      stepOptions?: PortableStepOptions,
    ): Promise<T> {
      const key = nextKey("step", name);
      const existing = steps[key];
      if (existing?.status === "completed") {
        return existing.value as T;
      }
      if (existing?.status === "failed") {
        throw new Error(existing.errorMessage ?? `Step "${name}" failed.`);
      }
      const attempt = (existing?.attempts ?? 0) + 1;
      const maxRetries = stepOptions?.retries ?? 0;
      const backoffMs = stepOptions?.backoffMs ?? 1_000;
      try {
        const value = await fn();
        steps[key] = { key, status: "completed", value, attempts: attempt };
        return value;
      } catch (caught) {
        const error = caught instanceof Error ? caught : new Error(String(caught));
        if (attempt <= maxRetries) {
          steps[key] = {
            key,
            status: "retrying",
            errorMessage: error.message,
            attempts: attempt,
          };
          throw new SuspendToolRunSignal({
            kind: "retry-step",
            key,
            wakeAt: now() + backoffMs * attempt,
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
    },
    async sleep(ms: number): Promise<void> {
      const key = nextKey("sleep", String(ms));
      if (baseJournal.completedSleeps[key] === true) return;
      throw new SuspendToolRunSignal({
        kind: "sleep",
        key,
        wakeAt: now() + Math.max(0, ms),
      });
    },
    async hook<T = unknown>(token: string): Promise<T> {
      const key = nextKey("hook", token);
      if (Object.hasOwn(baseJournal.resolvedHooks, key)) {
        return baseJournal.resolvedHooks[key] as T;
      }
      throw new SuspendToolRunSignal({
        kind: "hook",
        key,
        token,
      });
    },
    async ask<T = unknown>(request: unknown): Promise<T> {
      const key = nextKey("ask", "prompt");
      if (Object.hasOwn(baseJournal.resolvedAsks, key)) {
        return baseJournal.resolvedAsks[key] as T;
      }
      throw new SuspendToolRunSignal({
        kind: "ask",
        key,
        request,
      });
    },
    async agent<T = unknown>(request: unknown): Promise<T> {
      const key = nextKey("agent", "call");
      if (Object.hasOwn(baseJournal.resolvedAgents, key)) {
        return baseJournal.resolvedAgents[key] as T;
      }
      throw new SuspendToolRunSignal({
        kind: "agent",
        key,
        request,
      });
    },
    continueAsNew(nextInput: unknown): never {
      throw new ContinueAsNewSignal(nextInput);
    },
  };

  try {
    const output = await options.handler(options.input, ctx);
    return { kind: "done", output, journal: snapshotJournal() };
  } catch (caught) {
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
