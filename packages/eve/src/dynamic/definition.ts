import type { HistoryMessage as ModelMessage } from "#shared/history-message.js";

import type { SessionFrame } from "#dynamic/session-frame.js";
import { stampDefinitionKey } from "#internal/authored-definition/source-identity.js";
import type { SessionContext } from "#context/session-context.js";

export type { DynamicTurn, SessionFrame } from "#dynamic/session-frame.js";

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
 * Pass a {@link DefinedMemo} created with {@link defineMemo} as the first argument to share a
 * memoized result across separate dynamic files and hooks in the same session, and to coalesce
 * concurrent calls to the same `(memo, key)`.
 *
 * Code outside a memo runs again at every evaluation, which is every model call. Put every
 * network request, database query, API call, and sandbox read inside a memo. The key sets how
 * long the result stays fixed: `ctx.turn?.id ?? null` for once per turn, `ctx.session.id` for once
 * per session, or a tenant or channel ID to keep it until that ID changes.
 */
export type Memo = {
  <T>(key: DynamicKey, fn: (occurrence: Occurrence) => T | Promise<T>): Promise<T>;
  <TKey extends DynamicKey, TResult>(memo: DefinedMemo<TKey, TResult>, key: TKey): Promise<TResult>;
};

const MEMO_SENTINEL: unique symbol = Symbol.for("eve.memo");
const RESERVED_MEMO_NAME_PREFIXES = ["eve.", "eve:"] as const;

/** An opaque shared memo created by {@link defineMemo}. Pass it to `ctx.memo(memo, key)`. */
export interface DefinedMemo<TKey extends DynamicKey = DynamicKey, TResult = unknown> {
  readonly [MEMO_SENTINEL]: {
    readonly name: string;
    readonly fn: (key: TKey, occurrence: Occurrence) => TResult | Promise<TResult>;
  };
}

/**
 * Defines a named, session-shared memo that can be imported into multiple dynamic files and hooks
 * and called via `ctx.memo(memo, key)`.
 *
 * Unlike inline `ctx.memo(key, fn)` (which is isolated per mounted file), calls to the same
 * `defineMemo` handle with the same key share one cached JSON result across definitions in the
 * session and coalesce concurrent in-flight calls into a single execution of `fn`.
 *
 * Names starting with `"eve."` or `"eve:"` are reserved for framework internals.
 *
 * ```ts
 * import { defineMemo } from "eve";
 *
 * export const workspaceMemo = defineMemo("workspace", (tenantId: string) =>
 *   db.getWorkspace(tenantId),
 * );
 *
 * // In agent/tools/crm.ts and agent/instructions/tenant.ts:
 * const workspace = await ctx.memo(workspaceMemo, tenantId);
 * ```
 */
export function defineMemo<TKey extends DynamicKey, TResult>(
  name: string,
  fn: (key: TKey, occurrence: Occurrence) => TResult | Promise<TResult>,
): DefinedMemo<TKey, TResult> {
  if (typeof name !== "string" || name.length === 0) {
    throw new Error("defineMemo() requires a non-empty string name.");
  }
  const reserved = RESERVED_MEMO_NAME_PREFIXES.find((prefix) => name.startsWith(prefix));
  if (reserved !== undefined) {
    throw new Error(
      `defineMemo() name "${name}" uses the reserved "${reserved}" prefix. Use an application-owned namespace instead.`,
    );
  }
  if (typeof fn !== "function") {
    throw new Error("defineMemo() requires a function as its second argument.");
  }
  return { [MEMO_SENTINEL]: { fn, name } };
}

export function isDefinedMemo(value: unknown): value is DefinedMemo {
  return typeof value === "object" && value !== null && MEMO_SENTINEL in value;
}

export function definedMemoOf<TKey extends DynamicKey, TResult>(
  memo: DefinedMemo<TKey, TResult>,
): {
  readonly name: string;
  readonly fn: (key: TKey, occurrence: Occurrence) => TResult | Promise<TResult>;
} {
  return memo[MEMO_SENTINEL];
}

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

/**
 * Cross-instance brand on a `defineDynamic()` value, holding its function. `Symbol.for` lets the
 * compiler's module copy and the author's import share the key, and keeping it unexported makes
 * the sentinel opaque: only `defineDynamic()` (and eve's own resolvers built on it) produce one.
 */
const DYNAMIC_SENTINEL: unique symbol = Symbol.for("eve.dynamic");

/** An opaque `defineDynamic()` value. Only `defineDynamic()` produces one. */
export interface DynamicSentinel<TResult = unknown, TContext = DynamicContext> {
  readonly [DYNAMIC_SENTINEL]: (ctx: TContext) => TResult | Promise<TResult>;
}

/** `defineDynamic()` typed for the folder it's authored in. */
export type DefineDynamic<TResult, TContext = DynamicContext> = (
  fn: (ctx: TContext) => TResult | Promise<TResult>,
) => DynamicSentinel<TResult, TContext>;

/**
 * Defines a value that depends on the session: a function of the session as of its latest
 * commit. eve calls it in each step that needs the value, before each model call today, and
 * installs what it returns, or nothing for `null`. The folder or field decides what it returns:
 * tools in `agent/tools/`, skills in `agent/skills/`, a model in an agent's `model` field.
 *
 * The function runs before every model call, not once per turn: a turn with 20 model calls runs
 * it 20 times. Wrap every network request, database query, API call, and sandbox read in
 * `ctx.memo(key, fn)`. Outside a memo, that work adds its latency to every model call and counts
 * against the service's rate limits on each one. Inside, `fn` runs once per key, and a later
 * evaluation, in any process, gets the result it kept.
 *
 * ```ts
 * import { defineDynamic } from "eve/tools";
 *
 * export default defineDynamic(async (ctx) => {
 *   const tenantId = ctx.session.auth.current?.attributes.tenantId;
 *   if (!tenantId) return null;
 *   const rows = await ctx.memo(tenantId, () => db.crmTools(tenantId));
 *   return Object.fromEntries(rows.map((row) => [row.slug, crmTool(row)]));
 * });
 * ```
 */
export function defineDynamic<TResult, TContext extends DynamicModelContext = DynamicContext>(
  fn: (ctx: TContext) => TResult | Promise<TResult>,
): DynamicSentinel<TResult, TContext> {
  assertDynamicFunction(fn, "defineDynamic()");
  const sentinel = { [DYNAMIC_SENTINEL]: fn };
  stampDefinitionKey(sentinel, "dynamic");
  return sentinel;
}

function assertDynamicFunction(value: unknown, subject: string): void {
  if (typeof value === "function") return;
  if (typeof value === "object" && value !== null && "events" in value) {
    throw new Error(
      `${subject} takes a function of the session, not an events map: defineDynamic(async (ctx) => value). Key work that should run once per session, turn, or tenant with ctx.memo(key, fn).`,
    );
  }
  throw new Error(`${subject} takes a function: defineDynamic(async (ctx) => value).`);
}

export function isDynamicSentinel(value: unknown): value is DynamicSentinel {
  return typeof value === "object" && value !== null && DYNAMIC_SENTINEL in value;
}

export function dynamicEvaluate<TResult, TContext>(
  sentinel: DynamicSentinel<TResult, TContext>,
): (ctx: TContext) => TResult | Promise<TResult> {
  return sentinel[DYNAMIC_SENTINEL];
}

export function assertDynamicSentinelKeys(sentinel: DynamicSentinel, message: string): void {
  assertDynamicFunction(dynamicEvaluate(sentinel), `${message} defineDynamic()`);
  const unknownKeys = Object.keys(sentinel);
  if (unknownKeys.length > 0) {
    throw new Error(
      `${message} defineDynamic() takes only a function; unknown key(s): ${unknownKeys.join(", ")}. Packaging configuration such as build.externalDependencies belongs on the root agent.ts.`,
    );
  }
}
