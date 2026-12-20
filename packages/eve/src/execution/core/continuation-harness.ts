import { FINAL_OUTPUT_MISSING } from "#harness/final-output.js";
import {
  defineHarness,
  MODEL_ONLY_NEXT_STAGE,
  type Harness,
  type HarnessAction,
  type HarnessDefinition,
  type HarnessNextContext,
} from "#shared/harness-definition.js";

const MAX_LENGTH_CONTINUATIONS = 3;
const MAX_MISSING_FINAL_OUTPUT_RETRIES = 2;
const LENGTH_CONTINUATION_PROMPT =
  "Your previous response reached the output length limit before finishing. Continue directly from where it stopped and take the next tool call or complete your reply. Do not repeat completed work and do not mention this notice.";

const canRetrySettle = (ctx: HarnessNextContext, action: HarnessAction): boolean =>
  ctx.reason === "model" &&
  "settle" in action &&
  ctx.lastStep?.endedTurn !== true &&
  ctx.lastStep?.deliveredFinalOutput !== true;

const modelOnlyNext = (next: NonNullable<HarnessDefinition["next"]>): Harness =>
  defineHarness({ next: Object.assign(next, { [MODEL_ONLY_NEXT_STAGE]: true as const }) });

const missingFinalOutput = /*#__PURE__*/ modelOnlyNext(async (ctx, below) => {
  const action = await below();
  if (
    !canRetrySettle(ctx, action) ||
    ctx.lastStep?.hasOutputSchema !== true ||
    ctx.lastStep.finishReason === "length" ||
    ctx.continuations >= MAX_MISSING_FINAL_OUTPUT_RETRIES
  ) {
    return action;
  }
  return {
    model: {
      message: {
        content: FINAL_OUTPUT_MISSING,
        kind: "execution.retry",
        ...(ctx.turn?.id !== undefined && { metadata: { "eve.turn": ctx.turn.id } }),
        role: "user",
      },
    },
  };
});

const lengthContinuation = /*#__PURE__*/ modelOnlyNext(async (ctx, below) => {
  const action = await below();
  if (!canRetrySettle(ctx, action) || ctx.lastStep?.finishReason !== "length") return action;
  let count = 0;
  for (let index = ctx.history.length - 1; index >= 0; index -= 1) {
    const message = ctx.history[index];
    if (message?.role === "assistant") continue;
    if (message?.role !== "user" || message.content !== LENGTH_CONTINUATION_PROMPT) break;
    count += 1;
  }
  return count < MAX_LENGTH_CONTINUATIONS
    ? { model: { message: LENGTH_CONTINUATION_PROMPT } }
    : action;
});

export const defaultContinuationHarness: Harness = /*#__PURE__*/ defineHarness([
  missingFinalOutput,
  lengthContinuation,
]);
