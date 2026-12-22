import { type AlsContext, activeAlsContext } from "#context/container.js";
import { ContextKey } from "#context/key.js";
import { defineState } from "#definitions/authoring/state.js";
import {
  defineHarness,
  type Harness,
  type HarnessAction,
  type HarnessObserverContext,
} from "#shared/harness-definition.js";

/** Options for {@link createMaxStepsHarness}. */
export interface MaxStepsHarnessOptions {
  /** Policy when the per-turn step limit is reached. Defaults to `"fail"`. */
  readonly onExceed?: "cancel" | "fail" | "wrapUp";
}

export interface StaticMaxStepsHarnessSpec {
  readonly kind: "max-steps";
  readonly limit: number;
  readonly onExceed?: "cancel" | "fail" | "wrapUp";
}

interface StepCounterState {
  readonly count: number;
  readonly lastKey: string;
  readonly limit?: number;
  readonly pendingCall?: true;
  readonly turnId: string;
}

const DEFAULT_MAX_STEPS = 200;

const maxStepsLimitKey = new ContextKey<number>("eve/max-steps:limit");
const staticMaxStepsSpecs = new WeakMap<Harness, StaticMaxStepsHarnessSpec>();
const suppressedLimitActions = new WeakMap<object, HarnessAction>();

const maxStepsState = /*#__PURE__*/ defineState<StepCounterState | undefined>(
  "eve/max-steps",
  () => undefined,
);

export function staticMaxStepsHarnessSpecOf(
  harness: Harness,
): StaticMaxStepsHarnessSpec | undefined {
  return staticMaxStepsSpecs.get(harness);
}

/** Creates a harness layer enforcing a per-turn step limit. */
export function createMaxStepsHarness(
  limit: number | ((ctx: HarnessObserverContext) => number),
  options: MaxStepsHarnessOptions = {},
): Harness {
  const onExceed = options.onExceed ?? "fail";
  const maxOf = (ctx: HarnessObserverContext): number => {
    const raw = typeof limit === "function" ? limit(ctx) : limit;
    return Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : DEFAULT_MAX_STEPS;
  };
  const turnCount = (turnId: string | undefined): number => {
    const s = maxStepsState.get();
    return s && turnId && s.turnId === turnId ? s.count : 0;
  };
  const exceeded = (count: number) => `The turn ran ${count} steps without settling.`;
  const failLimit = (count: number, underlying?: HarnessAction): HarnessAction => {
    const result: HarnessAction = {
      fail: { code: "TURN_STEP_LIMIT", message: exceeded(count) },
    };
    if (underlying !== undefined) suppressedLimitActions.set(result, underlying);
    return result;
  };

  const harness = defineHarness({
    next: async (ctx, below) => {
      const action = await below();
      const max = maxOf(ctx);
      activeAlsContext()?.set(maxStepsLimitKey, max);
      if (ctx.reason !== "model" && ctx.reason !== "call" && ctx.reason !== "tasks") return action;
      const isLimit = typeof action.fail === "object" && action.fail.code === "TURN_STEP_LIMIT";
      const effectiveAction = isLimit
        ? (suppressedLimitActions.get(action) ?? { model: true })
        : action;
      if (!effectiveAction.model && !effectiveAction.call && !isLimit) {
        if (!effectiveAction.wait) {
          if (maxStepsState.get()) maxStepsState.update(() => undefined);
          activeAlsContext()?.delete(maxStepsLimitKey);
        }
        return action;
      }
      const turnId = ctx.turn?.id ?? "";
      const key = `${ctx.reason}:${ctx.history.length}:${ctx.calls.length}`;
      const cur = maxStepsState.get();
      let count = cur && cur.turnId === turnId ? cur.count : 0;
      const continuingFromCountedCall =
        ctx.reason === "call" &&
        effectiveAction.call === undefined &&
        cur?.turnId === turnId &&
        cur.pendingCall === true;
      if (!cur || cur.turnId !== turnId || cur.lastKey !== key) {
        if (!continuingFromCountedCall) count += 1;
        const pendingCall = effectiveAction.call !== undefined ? (true as const) : undefined;
        maxStepsState.update(() => ({
          count,
          lastKey: key,
          limit: max,
          ...(pendingCall !== undefined && { pendingCall }),
          turnId,
        }));
      } else if (cur.limit !== max) {
        maxStepsState.update(() => ({ ...cur, limit: max }));
      }
      if (count < max) return effectiveAction;
      if (onExceed === "wrapUp") {
        return count === max ? effectiveAction : failLimit(count, effectiveAction);
      }
      return onExceed === "cancel"
        ? { cancel: exceeded(count) }
        : failLimit(count, effectiveAction);
    },
    ...(onExceed === "wrapUp" && {
      request: async (ctx, below) => {
        const req = await below();
        if (ctx.purpose === "turn" && turnCount(ctx.turn?.id) >= maxOf(ctx)) {
          ctx.announce({
            key: "eve.max-steps",
            kind: "context.instruction",
            render: () => "Step limit reached. Provide your final answer without calling tools.",
            value: ctx.turn?.id ?? "wrapUp",
          });
        }
        return req;
      },
      selectTools: async (ctx, below) =>
        turnCount(ctx.turn?.id) >= maxOf(ctx) ? {} : await below(),
    }),
  });
  if (typeof limit === "number") {
    staticMaxStepsSpecs.set(harness, {
      kind: "max-steps",
      limit,
      ...(options.onExceed !== undefined && { onExceed: options.onExceed }),
    });
  }
  return harness;
}

/** Default core max-steps harness enforcing a 200-step per-turn limit. */
export const defaultMaxStepsHarness: Harness =
  /*#__PURE__*/ createMaxStepsHarness(DEFAULT_MAX_STEPS);

export function enforceDurableContinuationStepLimit(
  ctx: AlsContext,
  reentries: number,
): string | undefined {
  const limit = ctx.has(maxStepsLimitKey) ? ctx.require(maxStepsLimitKey) : DEFAULT_MAX_STEPS;
  if (reentries > limit) {
    return `Durable tool exceeded the ${limit}-step limit.`;
  }
  return undefined;
}
