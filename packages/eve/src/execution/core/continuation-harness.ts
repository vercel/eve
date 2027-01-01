import { defineState } from "#definitions/authoring/state.js";
import {
  defineHarness,
  type Harness,
  type HarnessAction,
  type HarnessNextContext,
} from "#shared/harness-definition.js";

const MAX_LENGTH_CONTINUATIONS = 2;
const LENGTH_CONTINUATION_PROMPT =
  "Your previous response reached the single-step output length limit before finishing. Continue directly from where it stopped, keep large writes split into smaller incremental steps or modular files, and take the next tool call or complete your reply. Do not repeat completed work and do not mention this notice.";

const lengthContinuationState = /*#__PURE__*/ defineState<
  | { readonly turnId: string | undefined; readonly callCount: number; readonly count: number }
  | undefined
>("eve/length-continuation", () => undefined);

const canRetrySettle = (ctx: HarnessNextContext, action: HarnessAction): boolean =>
  ctx.reason === "model" && "settle" in action && ctx.lastStep?.endedTurn !== true;

const lengthContinuation: Harness = /*#__PURE__*/ defineHarness({
  next: async (ctx, below) => {
    const action = await below();
    if (ctx.reason !== "model") return action;
    if (!canRetrySettle(ctx, action) || ctx.lastStep?.finishReason !== "length") {
      if (lengthContinuationState.get() !== undefined) {
        lengthContinuationState.update(() => undefined);
      }
      return action;
    }
    const turnId = ctx.turn?.id;
    const callCount = ctx.calls.length;
    const prev = lengthContinuationState.get();
    const count =
      prev !== undefined && prev.turnId === turnId && prev.callCount === callCount ? prev.count : 0;
    if (count >= MAX_LENGTH_CONTINUATIONS) return action;
    lengthContinuationState.update(() => ({ callCount, count: count + 1, turnId }));
    return { model: { message: LENGTH_CONTINUATION_PROMPT } };
  },
});

/** Default length-continuation harness included in {@link defaultCoreHarness}. */
export const defaultContinuationHarness: Harness = /*#__PURE__*/ defineHarness([
  lengthContinuation,
]);
