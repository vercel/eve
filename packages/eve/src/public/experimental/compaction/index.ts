export type { CheckpointPlacement } from "./default-engine.js";
export { defaultCompaction, type DefaultCompactionOptions } from "./default.js";
export { nativeCompaction, type NativeCompactionOptions } from "./native.js";
export { referenceCompaction, type ReferenceCompactionOptions } from "./reference.js";
export { withoutInjected } from "./injected.js";
export { textCompaction, type TextCompactionOptions } from "./text.js";
export { CompactionOverflowError } from "#shared/compaction-strategy.js";
export type { Below, CompactionContext, CompactionStrategy } from "#shared/compaction-strategy.js";
export type { StoredHistoryMessage } from "#shared/history-message.js";
