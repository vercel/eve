import type { SessionContext } from "#context/session-context.js";
import type { SessionFrame } from "#dynamic/session-frame.js";
import type { HistoryMessage as ModelMessage } from "#shared/history-message.js";

export const DYNAMIC_SENTINEL: unique symbol = Symbol.for("eve.dynamic");
export const DYNAMIC_LIFETIME: unique symbol = Symbol.for("eve.dynamic.lifetime");

/**
 * How often eve re-evaluates a `defineDynamic()` function during a turn.
 *
 * - `"step"` (default): runs before every model call.
 * - `"turn"`: runs once per turn and reuses the result across steps of the same turn,
 *   re-evaluating if the turn ends or if turn-level inputs change (model, caller auth,
 *   steering, sign-in settlement, compaction, clear, or deployment).
 */
export type DynamicLifetime = "step" | "turn";

/** Options for {@link defineDynamic}. */
export interface DynamicOptions {
  /**
   * How long eve reuses a resolved value before re-running the function.
   *
   * Set `"turn"` when the definition depends only on turn-level inputs (caller auth,
   * tenant or feature flags, channel, turn input, or selected model) rather than intra-turn
   * tool calls or state updates. On a cold process mid-turn, definitions with live callbacks
   * (such as tools or connections) still rebuild their callbacks once; wrap external I/O in
   * `ctx.memo(ctx.turn?.id ?? null, fn)` if cold rebuilds must also avoid that I/O.
   *
   * @default "step"
   */
  readonly lifetime?: DynamicLifetime;
}

/**
 * One run of a memo or a hook handler. A retry of the same run, after a process failed
 * before its step was saved, has the same `idempotencyKey`.
 *
 * A memo's `idempotencyKey` is stable per session, definition, and memo key: it also repeats
 * when the same key runs again after a deployment change discarded its result, or after an
 * evaluation that didn't use it. A service that honors the key answers those runs with its first
 * response; when a run needs fresh data, send a key of your own instead.
 */
export interface Occurrence {
  /** Pass it to an external service, so a retried effect doesn't happen twice. */
  readonly idempotencyKey: string;
  readonly abortSignal: AbortSignal;
}

/**
 * A memo key: any JSON value, compared as canonical JSON, such as a tenant ID or
 * `["tables", ctx.session.id]`. `undefined` reads as `null`.
 */
export type DynamicKey = unknown;

/**
 * Runs `fn` the first time the session sees `key` from this definition, keeps the JSON it returns,
 * and returns the kept result for the same key afterwards, in any process. Only the keys the
 * latest successful evaluation used stay kept, and a deployment change discards them: a key used
 * again after either runs `fn` again.
 *
 * Code outside a memo runs again at every evaluation, which is every model call. Put every
 * network request, database query, API call, and sandbox read inside a memo. The key sets how
 * long the result stays fixed: `ctx.turn?.id ?? null` for once per turn, `ctx.session.id` for once
 * per session, or a tenant or channel ID to keep it until that ID changes.
 */
export type Memo = <T>(
  key: DynamicKey,
  fn: (occurrence: Occurrence) => T | Promise<T>,
) => Promise<T>;

/** What a dynamic agent `model` reads. The model isn't chosen yet, so there's no `ctx.model`. */
export interface DynamicModelContext extends SessionFrame {
  readonly memo: Memo;
  /** The conversation history as of the latest commit, assembled when something reads it. */
  messages(): Promise<readonly ModelMessage[]>;
}

/** What a dynamic value reads: the session as of its latest commit, and the model chosen for it. */
export interface DynamicContext extends DynamicModelContext {
  /** The model chosen for the session. */
  readonly model: { readonly id: string };
  /**
   * Resolves the session's sandbox, starting it on first use, as `ctx.getSandbox()` does in a
   * tool or hook. A dynamic value runs before every model call, so call it inside `ctx.memo`,
   * keyed on what would change what you read: outside a memo, every model call waits on the
   * sandbox, and the first one waits for it to start.
   *
   * ```ts
   * const checkout = calls(ctx.view, { name: "checkout" })
   *   .filter((call) => call.state === "completed")
   *   .at(-1);
   * if (!checkout) return null;
   * const guidelines = await ctx.memo(["agents-md", checkout.callId], async () => {
   *   const sandbox = await ctx.getSandbox();
   *   return sandbox.readTextFile({ path: "AGENTS.md" });
   * });
   * ```
   */
  readonly getSandbox: SessionContext["getSandbox"];
}

export const TOOL_BRAND: symbol = Symbol.for("eve:tool-brand");

export function isBrandedToolEntry(value: unknown): boolean {
  return (
    typeof value === "object" &&
    value !== null &&
    (value as Record<symbol, unknown>)[TOOL_BRAND] === true
  );
}

/** An opaque `defineDynamic()` value. Only `defineDynamic()` produces one. */
export interface DynamicSentinel<TResult = unknown, TContext = DynamicContext> {
  readonly [DYNAMIC_SENTINEL]: (ctx: TContext) => TResult | Promise<TResult>;
  readonly [DYNAMIC_LIFETIME]?: DynamicLifetime;
}

export function hasDynamicSentinel(value: unknown): boolean {
  return typeof value === "object" && value !== null && DYNAMIC_SENTINEL in value;
}
