export {
  defaultCompaction,
  type DefaultCompactionOptions,
} from "#execution/compaction/strategies/default.js";
export { withoutInjected } from "#execution/compaction/strategies/injected.js";
export {
  textCompaction,
  type TextCompactionOptions,
} from "#execution/compaction/strategies/text.js";
export { CompactionOverflowError } from "#shared/compaction-strategy.js";
export type { Below, CompactionContext, CompactionStrategy } from "#shared/compaction-strategy.js";
export type { StoredHistoryMessage } from "#shared/history-message.js";
