export {
  defaultCompaction,
  type DefaultCompactionOptions,
} from "#execution/compaction/strategies/default.js";
export { withoutInjected } from "#execution/compaction/strategies/injected.js";
export {
  textCompaction,
  type TextCompactionOptions,
} from "#execution/compaction/strategies/text.js";
export {
  createSummaryMessage,
  type EveHistorySplit,
  type EveToolResultContext,
  extractSummary,
  type ExtractedSummary,
  isSummaryMessage,
  mapToolResults,
  markSummaryMessage,
  splitHistory,
  type SplitHistoryOptions,
} from "#execution/compaction/eve-message-history.js";
export type { EveMessage, EveMessageContent, EveToolResultPart } from "#shared/eve-message.js";
export { CompactionOverflowError } from "#shared/compaction-strategy.js";
export type { Below, CompactionContext, CompactionStrategy } from "#shared/compaction-strategy.js";
export type { StoredHistoryMessage } from "#shared/history-message.js";
