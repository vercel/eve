import { DEFAULT_COMPACTION_THRESHOLD } from "#shared/compaction.js";
import {
  defineHarness,
  type Harness,
  type HarnessCompactionStrategy,
} from "#shared/harness-definition.js";

import { assertThreshold } from "./budget.js";

/** Options for {@link nativeCompaction}. */
export interface NativeCompactionOptions {
  readonly threshold?: number;
}

export function nativeCompactionStrategy(
  options: NativeCompactionOptions = {},
): HarnessCompactionStrategy {
  if (options.threshold !== undefined) assertThreshold(options.threshold);
  return async (ctx) => {
    const fraction = options.threshold ?? ctx.threshold ?? DEFAULT_COMPACTION_THRESHOLD;
    assertThreshold(fraction);
    const { native } = ctx;
    if (native === undefined) {
      throw new Error(
        `nativeCompaction() needs a model with its own compaction, an OpenAI Responses model, and ${ctx.model.provider ?? "unknown"}/${ctx.model.id} has none. Use createCompactionHarness() or textCompaction() with this model.`,
      );
    }
    return await native.compact({ threshold: fraction });
  };
}

/** Creates a harness that runs provider-native compaction. */
export function nativeCompaction(options: NativeCompactionOptions = {}): Harness {
  return defineHarness({ compact: nativeCompactionStrategy(options) });
}
