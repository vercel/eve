import {
  DYNAMIC_SENTINEL,
  hasDynamicSentinel,
  type DynamicContext,
  type DynamicModelContext,
  type DynamicSentinel,
} from "#shared/dynamic-sentinel.js";
import { stampDefinitionKey } from "#internal/authored-definition/source-identity.js";

export type { DynamicTurn, SessionFrame } from "#dynamic/session-frame.js";
export type {
  DynamicContext,
  DynamicKey,
  DynamicModelContext,
  DynamicSentinel,
  Memo,
  Occurrence,
} from "#shared/dynamic-sentinel.js";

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
  return hasDynamicSentinel(value);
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
