import type { CompactionPort } from "#harness/ports.js";
import { withPromptMeasurement } from "#execution/compaction/engine.js";
import { compactHistory, historyBeforeCall } from "#execution/compaction/step.js";

export function createExecutionCompactionPort(): CompactionPort {
  return {
    compactHistory,
    maybeCompact: historyBeforeCall,
    recordPromptMeasurement: withPromptMeasurement,
  };
}
