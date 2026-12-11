import {
  DefaultModelRetryLayer,
  type ModelRetryDefinition,
} from "#execution/core/default-model-retry-layer.js";
import { defaultRecoveryLayers } from "#execution/model-port/default-policies.js";
import { FINAL_OUTPUT_MISSING } from "#harness/final-output.js";
import { staleAnswersPolicy, textAnswersPolicy } from "#harness/hitl/index.js";
import { defaultCompaction } from "#execution/compaction/strategies/default.js";
import { defaultCompactionOptionsOf } from "#shared/compaction-strategy.js";
import {
  defineHarness,
  type Harness,
  type HarnessNextContext,
} from "#shared/harness-definition.js";

const compactionPolicy = defineHarness({
  name: "eve/compaction",
  compact: (ctx) => defaultCompaction(defaultCompactionOptionsOf(ctx))(ctx),
});

const MAX_LENGTH_CONTINUATIONS = 3;
const MAX_MISSING_FINAL_OUTPUT_RETRIES = 2;
const LENGTH_CONTINUATION_PROMPT =
  "Your previous response reached the output length limit before finishing. Continue directly from where it stopped and take the next tool call or complete your reply. Do not repeat completed work and do not mention this notice.";

function defineModelRetryLayer(
  name: string,
  retry: NonNullable<ModelRetryDefinition[typeof DefaultModelRetryLayer]>,
  shouldRetry: (ctx: HarnessNextContext) => boolean,
): Harness {
  const layer: ModelRetryDefinition = {
    [DefaultModelRetryLayer]: retry,
    name,
    async next(ctx, below) {
      const action = await below();
      return "settle" in action && shouldRetry(ctx) ? { model: { message: retry.notice } } : action;
    },
  };
  return defineHarness(layer);
}

const lengthContinuation = defineModelRetryLayer(
  "eve/length-continuation",
  { reason: "length", notice: LENGTH_CONTINUATION_PROMPT },
  (ctx) => {
    let count = 0;
    for (let index = ctx.history.length - 1; index >= 0; index -= 1) {
      const message = ctx.history[index];
      if (message?.role === "assistant") continue;
      if (message?.role !== "user" || message.content !== LENGTH_CONTINUATION_PROMPT) break;
      count += 1;
    }
    return count < MAX_LENGTH_CONTINUATIONS;
  },
);

const missingFinalOutput = defineModelRetryLayer(
  "eve/missing-final-output",
  { reason: "missing_final_output", notice: FINAL_OUTPUT_MISSING, anchorNotice: true },
  (ctx) => ctx.continuations < MAX_MISSING_FINAL_OUTPUT_RETRIES,
);

/**
 * eve's default harness: model-call resilience (`eve/compact-on-overflow`, `eve/degrade-images`,
 * `eve/max-output-tokens`, `eve/unsupported-provider-tools`, `eve/empty-response`, `eve/retry`),
 * turn continuations (`eve/length-continuation`, `eve/missing-final-output`), default compaction
 * (`eve/compaction`), and answer admission (`eve/text-answers`, `eve/stale-answers`). The session
 * usage limit runs below every harness, so no layer can lift it.
 *
 * Composed underneath any user harness unless `extends: false` is set. Individual named layers can
 * be replaced in place via `defineHarness({ name, ... })` or removed via `disable: [...]`.
 */
export const defaultEveHarness: Harness = defineHarness({
  use: [
    ...defaultRecoveryLayers,
    lengthContinuation,
    missingFinalOutput,
    compactionPolicy,
    textAnswersPolicy(),
    staleAnswersPolicy(),
  ],
});
