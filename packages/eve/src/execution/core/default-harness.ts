import { defaultCompaction } from "#execution/compaction/strategies/default.js";
import { adaptCompactionStrategy } from "#execution/compaction/strategy.js";
import { defaultRecoveryLayers } from "#execution/model-port/default-policies.js";
import { FINAL_OUTPUT_MISSING } from "#harness/final-output.js";
import { defaultCompactionThresholdOf } from "#shared/compaction-strategy.js";
import {
  defineHarness,
  type Harness,
  type HarnessAction,
  type HarnessNextContext,
} from "#shared/harness-definition.js";

const compactionPolicy = defineHarness({
  compact: (ctx, below) => {
    const threshold = defaultCompactionThresholdOf(ctx);
    return adaptCompactionStrategy(
      defaultCompaction(threshold === undefined ? undefined : { threshold }),
    )(ctx, below);
  },
});

export const MODEL_ONLY_NEXT_STAGE: unique symbol = Symbol.for("eve.harness.next.model-only");

const MAX_LENGTH_CONTINUATIONS = 3;
const MAX_MISSING_FINAL_OUTPUT_RETRIES = 2;
const LENGTH_CONTINUATION_PROMPT =
  "Your previous response reached the output length limit before finishing. Continue directly from where it stopped and take the next tool call or complete your reply. Do not repeat completed work and do not mention this notice.";

const canRetrySettle = (ctx: HarnessNextContext, action: HarnessAction): boolean =>
  ctx.reason === "model" &&
  "settle" in action &&
  ctx.lastStep?.endedTurn !== true &&
  ctx.lastStep?.deliveredFinalOutput !== true;

const missingFinalOutputNext = Object.assign(
  async (ctx: HarnessNextContext, below: () => Promise<HarnessAction>): Promise<HarnessAction> => {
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
  },
  { [MODEL_ONLY_NEXT_STAGE]: true as const },
);

const missingFinalOutput = defineHarness({ next: missingFinalOutputNext });

const lengthContinuationNext = Object.assign(
  async (ctx: HarnessNextContext, below: () => Promise<HarnessAction>): Promise<HarnessAction> => {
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
  },
  { [MODEL_ONLY_NEXT_STAGE]: true as const },
);

const lengthContinuation = defineHarness({ next: lengthContinuationNext });

export const defaultEveHarness: Harness = defineHarness({
  use: [...defaultRecoveryLayers, missingFinalOutput, lengthContinuation, compactionPolicy],
});
