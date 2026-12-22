import { type AlsContext, activeAlsContext } from "#context/container.js";
import { ContextKey } from "#context/key.js";
import { defineState } from "#definitions/authoring/state.js";
import {
  defineHarness,
  type Harness,
  type HarnessObserverContext,
} from "#shared/harness-definition.js";

/** Options for {@link createMaxStepsHarness}. */
export interface MaxStepsHarnessOptions {
  /** Policy when the per-turn step limit is reached. Defaults to `"fail"`. */
  readonly onExceed?: "cancel" | "fail" | "wrapUp";
}

interface StepCounterState {
  readonly count: number;
  readonly lastKey: string;
  readonly limit?: number;
  readonly turnId: string;
}

const DEFAULT_MAX_STEPS = 200;

const maxStepsLimitKey = new ContextKey<number>("eve/max-steps:limit");

const maxStepsState = /*#__PURE__*/ defineState<StepCounterState | undefined>(
  "eve/max-steps",
  () => undefined,
);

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
  const failLimit = (count: number) => ({
    fail: { code: "TURN_STEP_LIMIT", message: exceeded(count) },
  });

  return defineHarness({
    next: async (ctx, below) => {
      const turnMax = maxOf(ctx);
      if (turnMax !== DEFAULT_MAX_STEPS) activeAlsContext()?.set(maxStepsLimitKey, turnMax);
      const action = await below();
      if (ctx.reason !== "model" && ctx.reason !== "call" && ctx.reason !== "tasks") return action;
      const isLimit = typeof action.fail === "object" && action.fail.code === "TURN_STEP_LIMIT";
      if (!action.model && !action.call && !isLimit) {
        if (!action.wait) {
          if (maxStepsState.get()) maxStepsState.update(() => undefined);
          activeAlsContext()?.delete(maxStepsLimitKey);
        }
        return action;
      }
      const turnId = ctx.turn?.id ?? "";
      const key = `${ctx.reason}:${ctx.history.length}:${ctx.calls.length}`;
      const cur = maxStepsState.get();
      let count = cur && cur.turnId === turnId ? cur.count : 0;
      if (!cur || cur.turnId !== turnId || cur.lastKey !== key) {
        count += 1;
        const max = maxOf(ctx);
        maxStepsState.update(() => ({ count, lastKey: key, limit: max, turnId }));
      }
      const max = maxOf(ctx);
      if (cur && cur.turnId === turnId && cur.limit !== max) {
        maxStepsState.update(() => ({ count, lastKey: key, limit: max, turnId }));
      }
      if (count < max) return isLimit ? { model: true } : action;
      if (onExceed === "wrapUp") {
        return count === max ? (isLimit ? { model: true } : action) : failLimit(count);
      }
      return onExceed === "cancel" ? { cancel: exceeded(count) } : failLimit(count);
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
}

/** Default core max-steps harness enforcing a 200-step per-turn limit. */
export const defaultMaxStepsHarness: Harness =
  /*#__PURE__*/ createMaxStepsHarness(DEFAULT_MAX_STEPS);

export function enforceDurableContinuationStepLimit(
  ctx: AlsContext,
  reentries: number,
): string | undefined {
  const storedLimit = maxStepsState.get()?.limit;
  const limit = ctx.has(maxStepsLimitKey)
    ? ctx.require(maxStepsLimitKey)
    : typeof storedLimit === "number"
      ? storedLimit
      : DEFAULT_MAX_STEPS;
  if (reentries > limit) {
    return `Durable tool exceeded the ${limit}-step limit.`;
  }
  return undefined;
}
