export type { CheckpointPlacement } from "#execution/compaction/strategies/default-engine.js";
export {
  defaultCompaction,
  type DefaultCompactionOptions,
} from "#execution/compaction/strategies/default.js";
export { withoutInjected } from "#execution/compaction/strategies/injected.js";
export {
  nativeCompaction,
  type NativeCompactionOptions,
} from "#execution/compaction/strategies/native.js";
export {
  referenceCompaction,
  type ReferenceCompactionOptions,
} from "#execution/compaction/strategies/reference.js";
export {
  textCompaction,
  type TextCompactionOptions,
} from "#execution/compaction/strategies/text.js";
export { CompactionOverflowError } from "#shared/compaction-strategy.js";
export type { Below, CompactionContext, CompactionStrategy } from "#shared/compaction-strategy.js";
export type { StoredHistoryMessage } from "#shared/history-message.js";
