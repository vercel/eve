import { defaultRecoveryLayers } from "#execution/model-port/default-policies.js";
import { staleAnswersPolicy, textAnswersPolicy } from "#harness/hitl/index.js";
import { defaultCompaction } from "#public/experimental/compaction/default.js";
import { defaultCompactionOptionsOf } from "#shared/compaction-strategy.js";
import { defineHarness, type Harness } from "#shared/harness-definition.js";

const compactionPolicy = defineHarness({
  name: "eve/compaction",
  compact: (ctx) => defaultCompaction(defaultCompactionOptionsOf(ctx))(ctx),
});

export const defaultEveHarness: Harness = defineHarness({
  use: [...defaultRecoveryLayers, compactionPolicy, textAnswersPolicy(), staleAnswersPolicy()],
});
