import type { ModelMessage } from "ai";

import { ContextKey } from "#context/key.js";

export type StepProviderToolResultPart = Extract<
  Extract<ModelMessage, { role: "tool" }>["content"][number],
  { type: "tool-result" }
>;

export interface StepToolProvenance {
  readonly providerToolResults: readonly StepProviderToolResultPart[];
  readonly unfoldedMessages: readonly ModelMessage[];
}

export const StepToolProvenanceKey = new ContextKey<StepToolProvenance>("eve.stepToolProvenance", {
  persistence: "virtual",
});

const STEP_PROVENANCE_BY_MESSAGES = new WeakMap<readonly unknown[], StepToolProvenance>();

export function attachStepToolProvenance(
  messages: readonly unknown[],
  provenance: StepToolProvenance,
): void {
  STEP_PROVENANCE_BY_MESSAGES.set(messages, provenance);
}

export function readStepToolProvenance(
  messages: readonly unknown[],
): StepToolProvenance | undefined {
  return STEP_PROVENANCE_BY_MESSAGES.get(messages);
}
