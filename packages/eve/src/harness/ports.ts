import type { LanguageModel, ModelMessage, SystemModelMessage, ToolSet, UserContent } from "ai";

import type { HarnessModelMessage } from "#harness/messages.js";
import type { Step } from "#harness/step/context.js";
import type { CompactionState, StepResult } from "#harness/types.js";

export interface HydrateAttachmentsOptions {
  readonly filesOutsideToolResults?: boolean;
}

export interface AttachmentPort {
  stageIncoming(message: string | UserContent): Promise<string | UserContent>;
  stageHistory(messages: readonly HarnessModelMessage[]): Promise<HarnessModelMessage[]>;
  stageToolMedia(messages: readonly ModelMessage[]): Promise<ModelMessage[]>;
  hydrateForModel(
    messages: readonly ModelMessage[],
    options?: HydrateAttachmentsOptions,
  ): Promise<ModelMessage[]>;
}

export const NOOP_ATTACHMENT_PORT: AttachmentPort = {
  async stageIncoming(message) {
    return message;
  },
  async stageHistory(messages) {
    return [...messages];
  },
  async stageToolMedia(messages) {
    return [...messages];
  },
  async hydrateForModel(messages) {
    return [...messages];
  },
};

export interface CompactionPromptMeasurementInput {
  readonly promptMessages?: readonly ModelMessage[];
  readonly inputTokens?: number;
  readonly modelId: string;
  readonly promptMessageCount?: number;
  readonly requestEnvelopeTokens?: number;
}

export interface CompactionBeforeCallInput {
  readonly messages: readonly HarnessModelMessage[];
  readonly promptMessages: readonly HarnessModelMessage[];
  readonly model: LanguageModel;
  readonly renew?: (rejection: unknown) => Promise<void>;
  readonly requestEnvelopeTokens: number;
  readonly request: {
    readonly instructions: string | SystemModelMessage | SystemModelMessage[] | undefined;
    readonly tools?: ToolSet;
  };
  readonly overflow?: true;
}

export interface CompactionPort {
  compactHistory(step: Step): Promise<StepResult>;
  maybeCompact(
    step: Step,
    input: CompactionBeforeCallInput,
  ): Promise<HarnessModelMessage[] | undefined>;
  recordPromptMeasurement(
    config: CompactionState,
    measured: CompactionPromptMeasurementInput,
  ): CompactionState;
}

export const NOOP_COMPACTION_PORT: CompactionPort = {
  async compactHistory(step) {
    return { next: null, session: step.session };
  },
  async maybeCompact() {
    return undefined;
  },
  recordPromptMeasurement(config) {
    return config;
  },
};
