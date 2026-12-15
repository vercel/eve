import type { PublicAgentStaticModelDefinition } from "#shared/agent-definition.js";
import type { StoredHistoryMessage } from "#shared/history-message.js";
import type { SandboxSession } from "#shared/sandbox-session.js";

export const DEFAULT_COMPACTION_THRESHOLD = 0.9;

/** A model call a strategy makes through `ctx.call()`. */
export interface CompactionCallRequest {
  /** Exactly what the model reads: eve adds no recalled memory, client context or announcements. */
  readonly messages: readonly StoredHistoryMessage[];
  /** The model to call. Defaults to the turn's model. */
  readonly model?: PublicAgentStaticModelDefinition;
  /** The system prompt. Defaults to the turn's instructions. */
  readonly system?: string;
  /** Provider options for this call, merged over the turn's. */
  readonly providerOptions?: Readonly<Record<string, Readonly<Record<string, unknown>>>>;
  /** `"turn"` sends the turn's tools, so the request matches the turn's cached prefix. Defaults to no tools. */
  readonly tools?: "turn";
  /** `"turn"` keeps the turn's prompt cache settings. Defaults to `"none"`, which turns the cache off. */
  readonly promptCache?: "turn" | "none";
  /**
   * Stops the answer once its text passes this many tokens, and returns the text so far with
   * `finishReason: "text-limit"`. Reasoning doesn't count. eve doesn't send it as `maxOutputTokens`: the call gets room
   * for this much text plus reasoning, within the model's context window.
   */
  readonly maxTextTokens?: number;
}

/** What `ctx.call()` returns: the assistant messages the model answered with, their text, and why it stopped. */
export interface CompactionCallResult {
  readonly messages: StoredHistoryMessage[];
  readonly text: string;
  /**
   * Why the model stopped, such as `"stop"`, `"length"` when it ran out of output tokens, or `"text-limit"` when eve
   * stopped it at `maxTextTokens`.
   */
  readonly finishReason: string;
}

/** What a compaction strategy reads, and the one model call it makes. */
export interface CompactionContext {
  /** The history to decide on, a copy the strategy may change. */
  readonly history: readonly StoredHistoryMessage[];
  /** `true` only when a client called `session.compact()`: compact whatever the size. */
  readonly requested: boolean;
  /**
   * `true` only on the retry after the provider rejected a request as longer than the model's
   * context window: compact whatever the size. Never `true` together with `requested`.
   */
  readonly overflow: boolean;
  /**
   * The next request's input tokens: the provider's count for the last request, plus eve's
   * estimate of what joined history since. Instructions, tools and recalled memory are included.
   */
  readonly tokens: number;
  /**
   * The tokens in the next request outside the history: instructions, tools and recalled memory,
   * in `estimate()` units.
   */
  readonly fixedTokens: number;
  readonly session: { readonly id: string };
  /**
   * The session's sandbox if it is already open, or `undefined` when the agent has no sandbox or
   * it has not started. A strategy can write what it drops to a file there and point the summary
   * at it. `{ start: true }` starts a sandbox that is not open yet, which can take seconds. Absent
   * when eve has no session to open one for.
   */
  readonly getSandbox?: (options?: {
    readonly start?: boolean;
  }) => Promise<SandboxSession | undefined>;
  /**
   * The session model: the AI SDK's `provider` and `modelId` (`"openai.responses"` for OpenAI's
   * Responses API called directly, `"gateway"` for a model routed through AI Gateway), and its
   * limits.
   */
  readonly model: {
    readonly provider: string;
    readonly modelId: string;
    /** The model's context window, in tokens. Absent when eve doesn't know the model's window. */
    readonly contextWindowTokens?: number;
    /** The most tokens the model writes in one response, from AI Gateway's model catalog. Absent when the catalog doesn't say. */
    readonly maxOutputTokens?: number;
  };
  /**
   * eve's estimate of the messages' tokens, in the provider's units: a quarter of their serialized
   * bytes, plus media, scaled by the ratio eve has measured between its estimate and the provider's
   * count. `estimate(messages) + fixedTokens` compares directly with `model.contextWindowTokens`.
   */
  estimate(messages: readonly StoredHistoryMessage[]): number;
  /**
   * Calls a model and returns what it answered. eve bills its usage to the compaction, and a
   * request longer than the model's context window throws `CompactionOverflowError`.
   */
  call(request: CompactionCallRequest): Promise<CompactionCallResult>;
  readonly abortSignal: AbortSignal;
}

/** The strategy under this one: eve's built-in compaction, run the first time it's called. */
export type Below<T> = () => Promise<T>;

/**
 * A compaction strategy, set on an agent as `experimental.compaction`. eve asks it once before
 * every model call (a retry after an empty response or a context-overflow error included) and
 * when a client calls `session.compact()`. It decides from `ctx` whether the history is due and
 * returns the history to keep, or `undefined` to keep it as it is. `below()` runs eve's built-in
 * compaction with the agent's `compaction` options, so `try { ... } catch { return below(); }` is
 * a fallback. eve checks that every user message keeps a kind, every call keeps its result, and
 * the result fits within the model's context window.
 */
export type CompactionStrategy = (
  ctx: CompactionContext,
  below: Below<readonly StoredHistoryMessage[] | undefined>,
) =>
  | Promise<readonly StoredHistoryMessage[] | undefined>
  | readonly StoredHistoryMessage[]
  | undefined;

export function compactionStrategy(value: unknown, field: string): CompactionStrategy {
  if (typeof value !== "function") {
    throw new Error(`"${field}" must be a compaction strategy: a function.`);
  }
  return value as CompactionStrategy;
}

export interface NativeCompaction {
  readonly isEnabled?: () => Promise<boolean>;
  compact(
    ctx: CompactionContext,
    fraction: number,
  ): Promise<readonly StoredHistoryMessage[] | undefined>;
  keepRecord(
    summarize: (ctx: CompactionContext) => Promise<readonly StoredHistoryMessage[] | undefined>,
  ): (ctx: CompactionContext) => Promise<readonly StoredHistoryMessage[] | undefined>;
}

interface CompactionInternals {
  readonly defaultThreshold?: number;
  readonly estimateRatio: number;
  readonly getSandbox?: CompactionContext["getSandbox"];
  readonly nativeCompaction: NativeCompaction | undefined;
  readonly recompacting: boolean;
  readonly summaryRatio: number;
}

const INTERNALS = new WeakMap<object, CompactionInternals>();

export function withCompactionInternals<T extends object>(
  ctx: T,
  internals: {
    readonly defaultThreshold?: number;
    readonly estimateRatio?: number;
    readonly getSandbox?: CompactionContext["getSandbox"];
    readonly nativeCompaction?: NativeCompaction;
    readonly recompacting: boolean;
    readonly summaryRatio?: number;
  },
): T {
  const estimateRatio = internals.estimateRatio ?? 1;
  INTERNALS.set(ctx, {
    ...(internals.defaultThreshold !== undefined && {
      defaultThreshold: internals.defaultThreshold,
    }),
    estimateRatio,
    ...(internals.getSandbox !== undefined && { getSandbox: internals.getSandbox }),
    nativeCompaction: internals.nativeCompaction,
    recompacting: internals.recompacting,
    summaryRatio: internals.summaryRatio ?? estimateRatio,
  });
  return ctx;
}

export function deriveCompactionContext(
  ctx: CompactionContext,
  changes: Partial<Pick<CompactionContext, "fixedTokens" | "history">>,
): CompactionContext {
  const derived = { ...ctx, ...changes };
  const internals = INTERNALS.get(ctx);
  if (internals !== undefined) INTERNALS.set(derived, internals);
  return derived;
}

export function defaultCompactionThresholdOf(ctx: object): number | undefined {
  return INTERNALS.get(ctx)?.defaultThreshold;
}

export function getSandboxOf(ctx: object): CompactionContext["getSandbox"] {
  return INTERNALS.get(ctx)?.getSandbox;
}

export function copyCompactionInternals<T extends object>(from: object, to: T): T {
  const internals = INTERNALS.get(from);
  if (internals !== undefined) INTERNALS.set(to, internals);
  return to;
}

export function nativeCompactionOf(ctx: object): NativeCompaction | undefined {
  return INTERNALS.get(ctx)?.nativeCompaction;
}

export function isRecompacting(ctx: object): boolean {
  return INTERNALS.get(ctx)?.recompacting === true;
}

export function estimateRatioOf(ctx: object): number {
  return INTERNALS.get(ctx)?.estimateRatio ?? 1;
}

/**
 * A summary or provider request was longer than the model's context window. A strategy can catch
 * it from `ctx.call()`, drop part of what it sent, and call again.
 */
export class CompactionOverflowError extends Error {
  override readonly name = "CompactionOverflowError";

  constructor(options: { readonly cause: unknown }) {
    super("The compaction request is longer than the model's context window.", options);
  }
}

export function summaryRatioOf(ctx: object): number {
  return INTERNALS.get(ctx)?.summaryRatio ?? 1;
}
