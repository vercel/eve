import type { ModelMessage } from "ai";

import { withModelPromptMeasurement } from "#execution/compaction/engine.js";
import type { CompactionConfig, CompactionState } from "#harness/types.js";
import type { RuntimeModelReference } from "#runtime/agent/bootstrap.js";

export function compactionConfig(
  compaction: CompactionState,
  reference: RuntimeModelReference,
  prompt?: {
    readonly messages: readonly ModelMessage[];
    readonly requestEnvelopeTokens: number;
  },
): CompactionConfig {
  const window = reference.contextWindowTokens;
  return {
    ...withModelPromptMeasurement(compaction, reference.id, prompt),
    ...(window !== undefined && { contextWindowTokens: window }),
  };
}
