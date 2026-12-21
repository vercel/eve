import {
  defaultCompactionStrategy,
  type CompactionHarnessOptions,
} from "#execution/core/compaction-harness.js";
import { defineHarness, type Harness } from "#shared/harness-definition.js";

export type { CompactionHarnessOptions };

/** Creates eve's default compaction harness (native compaction with text-summary fallback). */
export function createCompactionHarness(options: CompactionHarnessOptions = {}): Harness {
  return defineHarness({ compact: defaultCompactionStrategy(options) });
}
