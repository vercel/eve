import { type AlsContext, activeAlsContext } from "#context/container.js";
import { ContextKey } from "#context/key.js";
import { defineState } from "#definitions/authoring/state.js";
import type { DynamicSubagentMaxStepsHarnessSpec } from "#shared/dynamic-agent-config.js";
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

interface StepCounterState {
  readonly count: number;
  readonly counted?: true;
  readonly lastKey: string;
  readonly limit?: number;
  readonly pendingCall?: true;
  readonly turnId: string;
}

const DEFAULT_MAX_STEPS = 200;

const maxStepsLimitKey = new ContextKey<number>("eve/max-steps:limit");
const staticMaxStepsSpecs = new WeakMap<Harness, DynamicSubagentMaxStepsHarnessSpec>();
const suppressedLimitActions = new WeakMap<object, HarnessAction>();
const clearedStepState = new WeakMap<AlsContext, StepCounterState>();

const maxStepsState = /*#__PURE__*/ defineState<StepCounterState | undefined>(
  "eve/max-steps",
  () => undefined,
);

export function staticMaxStepsHarnessSpecOf(
  harness: Harness,
): DynamicSubagentMaxStepsHarnessSpec | undefined {
  return staticMaxStepsSpecs.get(harness);
}

/** Creates a harness layer enforcing a per-turn step limit. */
export function createMaxStepsHarness(
  limit: number | ((ctx: HarnessObserverContext) => number),
  options: MaxStepsHarnessOptions = {},
): Harness {
  const onExceed = options.onExceed ?? "fail";
  const normalizeLimit = (raw: number): number =>
    Number.isFinite(raw) && raw > 0 ? Math.max(1, Math.floor(raw)) : DEFAULT_MAX_STEPS;
  const maxOf = (ctx: HarnessObserverContext): number =>
    normalizeLimit(typeof limit === "function" ? limit(ctx) : limit);
  const turnState = (turnId: string | undefined): StepCounterState | undefined => {
    const s = maxStepsState.get();
    return s && turnId && s.turnId === turnId ? s : undefined;
  };
  const atWrapUpLimit = (ctx: HarnessObserverContext): boolean => {
    const s = turnState(ctx.turn?.id);
    return (s?.count ?? 0) >= (s?.limit ?? maxOf(ctx));
  };
  const exceeded = (count: number) => `The turn ran ${count} steps without settling.`;
  const failLimit = (count: number, underlying: HarnessAction): HarnessAction => {
    const result: HarnessAction = {
      fail: { code: "TURN_STEP_LIMIT", message: exceeded(count) },
    };
    suppressedLimitActions.set(result, underlying);
    return result;
  };

  const harness = defineHarness({
    next: async (ctx, below) => {
      const action = await below();
      const max = maxOf(ctx);
      activeAlsContext()?.set(maxStepsLimitKey, max);
      if (ctx.reason !== "model" && ctx.reason !== "call" && ctx.reason !== "tasks") return action;
      const isLimit =
        suppressedLimitActions.has(action) ||
        (typeof action.fail === "object" && action.fail.code === "TURN_STEP_LIMIT");
      const effectiveAction = isLimit
        ? (suppressedLimitActions.get(action) ?? { model: true })
        : action;
      if (!effectiveAction.model && !effectiveAction.call) {
        if (!effectiveAction.wait) {
          const prev = maxStepsState.get();
          const als = activeAlsContext();
          if (prev !== undefined) {
            if (als !== undefined) clearedStepState.set(als, prev);
            maxStepsState.update(() => undefined);
          }
          als?.delete(maxStepsLimitKey);
        }
        return action;
      }
      const turnId = ctx.turn?.id ?? "";
      const key = `${ctx.reason}:${ctx.history.length}:${ctx.calls.length}`;
      const als = activeAlsContext();
      const cur =
        maxStepsState.get() ?? (als !== undefined ? clearedStepState.get(als) : undefined);
      if (als !== undefined) clearedStepState.delete(als);
      let count = cur && cur.turnId === turnId ? cur.count : 0;
      const isCallAction = effectiveAction.call !== undefined;
      if (!cur || cur.turnId !== turnId || cur.lastKey !== key) {
        const continuingFromCountedCall =
          ctx.reason === "call" &&
          !isCallAction &&
          cur?.turnId === turnId &&
          cur.pendingCall === true;
        const counted = !continuingFromCountedCall;
        if (counted) count += 1;
        maxStepsState.update(() => ({
          count,
          ...(counted && { counted: true as const }),
          lastKey: key,
          limit: max,
          ...(isCallAction && { pendingCall: true as const }),
          turnId,
        }));
      } else {
        const needsCount = isCallAction && cur.counted !== true;
        if (needsCount) count += 1;
        const pendingCall = isCallAction ? (true as const) : undefined;
        if (needsCount || cur.pendingCall !== pendingCall || cur.limit !== max) {
          maxStepsState.update(() => ({
            count,
            ...((cur.counted === true || needsCount) && { counted: true as const }),
            lastKey: key,
            limit: max,
            ...(pendingCall !== undefined && { pendingCall }),
            turnId,
          }));
        }
      }
      if (count < max) return effectiveAction;
      if (onExceed === "wrapUp") {
        return count === max ? effectiveAction : failLimit(count, effectiveAction);
      }
      if (onExceed === "cancel") {
        const cancelled: HarnessAction = { cancel: exceeded(count) };
        suppressedLimitActions.set(cancelled, effectiveAction);
        return cancelled;
      }
      return failLimit(count, effectiveAction);
    },
    ...(onExceed === "wrapUp" && {
      request: async (ctx, below) => {
        const req = await below();
        if (ctx.purpose === "turn" && atWrapUpLimit(ctx)) {
          ctx.announce({
            key: "eve.max-steps",
            kind: "context.instruction",
            render: () => "Step limit reached. Provide your final answer without calling tools.",
            value: ctx.turn?.id ?? "wrapUp",
          });
        }
        return req;
      },
      selectTools: async (ctx, below) => (atWrapUpLimit(ctx) ? {} : await below()),
    }),
  });
  if (typeof limit === "number") {
    staticMaxStepsSpecs.set(harness, {
      kind: "max-steps",
      limit: normalizeLimit(limit),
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
  if (!ctx.has(maxStepsLimitKey)) return undefined;
  const limit = ctx.require(maxStepsLimitKey);
  if (reentries > limit) {
    return `Durable tool exceeded the ${limit}-step limit.`;
  }
  return undefined;
}
