export const PORTABLE_TOOL_JOURNAL_VERSION = 1 as const;

export interface PortableStepOptions {
  readonly retries?: number;
  readonly backoffMs?: number;
}

export interface PortableStepEntry {
  readonly key: string;
  readonly status: "completed" | "failed" | "retrying";
  readonly value?: unknown;
  readonly errorMessage?: string;
  readonly attempts: number;
  readonly nextRetryAt?: number;
}

export interface PortableResolvedValue {
  readonly value?: unknown;
}

export interface PortableToolJournal {
  readonly version: typeof PORTABLE_TOOL_JOURNAL_VERSION;
  readonly iteration: number;
  readonly steps: Readonly<Record<string, PortableStepEntry>>;
  readonly sleepDeadlines: Readonly<Record<string, number>>;
  readonly completedSleeps: Readonly<Record<string, true>>;
  readonly resolvedHooks: Readonly<Record<string, PortableResolvedValue>>;
  readonly resolvedAsks: Readonly<Record<string, PortableResolvedValue>>;
  readonly resolvedAgents: Readonly<Record<string, PortableResolvedValue>>;
}

export type PortableWait =
  | { readonly kind: "sleep"; readonly key: string; readonly wakeAt: number }
  | { readonly kind: "hook"; readonly key: string; readonly token: string }
  | { readonly kind: "ask"; readonly key: string; readonly request: unknown }
  | { readonly kind: "agent"; readonly key: string; readonly request: unknown }
  | {
      readonly kind: "retry-step";
      readonly key: string;
      readonly wakeAt: number;
      readonly attempt: number;
    };

export type PortableToolWakeEvent =
  | { readonly kind: "sleep.fired"; readonly key: string }
  | { readonly kind: "retry.fired"; readonly key: string; readonly attempt?: number }
  | { readonly kind: "hook.received"; readonly key: string; readonly payload: unknown }
  | { readonly kind: "ask.answered"; readonly key: string; readonly answer: unknown }
  | { readonly kind: "agent.completed"; readonly key: string; readonly output: unknown };

export type AdvanceToolRunResult<TOutput> =
  | { readonly kind: "done"; readonly output: TOutput; readonly journal: PortableToolJournal }
  | { readonly kind: "suspend"; readonly wait: PortableWait; readonly journal: PortableToolJournal }
  | {
      readonly kind: "continue-as-new";
      readonly nextInput: unknown;
      readonly journal: PortableToolJournal;
    }
  | { readonly kind: "failed"; readonly error: Error; readonly journal: PortableToolJournal };

export interface PortableToolContext {
  readonly signal: AbortSignal;
  step<T>(name: string, fn: () => Promise<T> | T, options?: PortableStepOptions): Promise<T>;
  sleep(ms: number): Promise<void>;
  hook<T = unknown>(token: string): Promise<T>;
  ask<T = unknown>(request: unknown): Promise<T>;
  agent<T = unknown>(request: unknown): Promise<T>;
  continueAsNew(nextInput: unknown): never;
}

export type PortableToolHandler<TInput, TOutput> = (
  input: TInput,
  ctx: PortableToolContext,
) => Promise<TOutput>;
