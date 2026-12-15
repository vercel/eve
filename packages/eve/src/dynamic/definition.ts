import {
  DYNAMIC_LIFETIME,
  DYNAMIC_SENTINEL,
  hasDynamicSentinel,
  type DynamicContext,
  type DynamicLifetime,
  type DynamicModelContext,
  type DynamicOptions,
  type DynamicSentinel,
} from "#shared/dynamic-sentinel.js";
import { stampDefinitionKey } from "#internal/authored-definition/source-identity.js";

export type { DynamicTurn, SessionFrame } from "#dynamic/session-frame.js";
export type {
  DynamicContext,
  DynamicKey,
  DynamicLifetime,
  DynamicModelContext,
  DynamicOptions,
  DynamicSentinel,
  Memo,
  Occurrence,
} from "#shared/dynamic-sentinel.js";

/** `defineDynamic()` typed for the folder it's authored in. */
export type DefineDynamic<TResult, TContext = DynamicContext> = (
  fn: (ctx: TContext) => TResult | Promise<TResult>,
  options?: DynamicOptions,
) => DynamicSentinel<TResult, TContext>;

/**
 * Defines a value that depends on the session: a function of the session as of its latest
 * commit. eve calls it in each step that needs the value, before each model call by default, and
 * installs what it returns, or nothing for `null`. The folder or field decides what it returns:
 * tools in `agent/tools/`, skills in `agent/skills/`, a model in an agent's `model` field.
 *
 * Pass `{ lifetime: "turn" }` to evaluate once per turn and reuse the result across steps of the
 * same turn (re-evaluating on a new turn, model change, caller auth change, steering, sign-in
 * settlement, compaction, clear, or deployment change). By default (`lifetime: "step"`), the
 * function runs before every model call: a turn with 20 model calls runs it 20 times. Wrap every
 * network request, database query, API call, and sandbox read in `ctx.memo(key, fn)` so repeated
 * evaluations and cold-process rebuilds reuse the saved result.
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
  options?: DynamicOptions,
): DynamicSentinel<TResult, TContext> {
  assertDynamicFunction(fn, "defineDynamic()");
  const lifetime = assertDynamicOptions(options, "defineDynamic()");
  const sentinel: DynamicSentinel<TResult, TContext> =
    lifetime === undefined
      ? { [DYNAMIC_SENTINEL]: fn }
      : { [DYNAMIC_LIFETIME]: lifetime, [DYNAMIC_SENTINEL]: fn };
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

function formatOptionValue(value: unknown): string {
  if (typeof value === "string") return JSON.stringify(value);
  try {
    return String(value);
  } catch {
    return Object.prototype.toString.call(value);
  }
}

function assertDynamicLifetime(value: unknown, subject: string): DynamicLifetime | undefined {
  if (value === undefined || value === "step") return undefined;
  if (value === "turn") return "turn";
  throw new Error(
    `${subject} option "lifetime" must be "step" or "turn"; got ${formatOptionValue(value)}.`,
  );
}

function assertDynamicOptions(options: unknown, subject: string): DynamicLifetime | undefined {
  if (options === undefined) return undefined;
  if (typeof options !== "object" || options === null || Array.isArray(options)) {
    throw new Error(`${subject} options must be an object, such as { lifetime: "turn" }.`);
  }
  const unknownKeys = Object.keys(options).filter((key) => key !== "lifetime");
  if (unknownKeys.length > 0) {
    throw new Error(
      `${subject} received unknown option(s): ${unknownKeys.join(", ")}. Supported options: lifetime.`,
    );
  }
  return assertDynamicLifetime((options as DynamicOptions).lifetime, subject);
}

export function isDynamicSentinel(value: unknown): value is DynamicSentinel {
  return hasDynamicSentinel(value);
}

export function dynamicEvaluate<TResult, TContext>(
  sentinel: DynamicSentinel<TResult, TContext>,
): (ctx: TContext) => TResult | Promise<TResult> {
  return sentinel[DYNAMIC_SENTINEL];
}

export function dynamicLifetime(sentinel: DynamicSentinel): DynamicLifetime | undefined {
  return sentinel[DYNAMIC_LIFETIME] === "turn" ? "turn" : undefined;
}

export function assertDynamicSentinelKeys(sentinel: DynamicSentinel, message: string): void {
  assertDynamicFunction(dynamicEvaluate(sentinel), `${message} defineDynamic()`);
  assertDynamicLifetime(sentinel[DYNAMIC_LIFETIME], `${message} defineDynamic()`);
  const unknownKeys = Object.keys(sentinel);
  if (unknownKeys.length > 0) {
    throw new Error(
      `${message} defineDynamic() takes only a function; unknown key(s): ${unknownKeys.join(", ")}. Packaging configuration such as build.externalDependencies belongs on the root agent.ts.`,
    );
  }
}
