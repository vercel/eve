import type { LanguageModel, ModelMessage, SystemModelMessage, ToolSet, UserContent } from "ai";

import type { StepCatalog } from "#execution/catalog/step-catalog.js";
import type { GenerationSteering } from "#harness/generation-steering.js";
import type { HarnessModelMessage } from "#harness/messages.js";
import type { ProgramRun } from "#harness/session-machine/programs.js";
import type { Step } from "#harness/step/context.js";
import type { TurnInput } from "#harness/step/intake.js";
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

export interface RepairToolHistoryInput {
  readonly messages: readonly ModelMessage[];
  readonly insertionIndex?: number;
  readonly endsRequest?: boolean;
}

export interface ModelPort {
  runModelStep(
    step: Step,
    input: {
      readonly turn: TurnInput;
      readonly generation: GenerationSteering;
    },
  ): Promise<StepResult>;
  repairToolHistory(input: RepairToolHistoryInput): {
    messages: ModelMessage[];
    insertionIndex: number | undefined;
  };
}

export const NOOP_MODEL_PORT: ModelPort = {
  async runModelStep() {
    throw new Error("ModelPort is not configured.");
  },
  repairToolHistory(input) {
    return {
      messages: [...input.messages],
      insertionIndex: input.insertionIndex,
    };
  },
};

export interface ToolPort {
  runProgramStep(step: Step, program: ProgramRun): Promise<StepResult>;
  stopProgram(step: Step, program: ProgramRun): Promise<void>;
}

export const NOOP_TOOL_PORT: ToolPort = {
  async runProgramStep() {
    throw new Error("ToolPort is not configured.");
  },
  async stopProgram() {
    throw new Error("ToolPort is not configured.");
  },
};

export interface PolicyPort {
  evaluateStepValues(
    step: Step,
    input: {
      readonly abortSignal?: AbortSignal;
      readonly conversation: readonly HarnessModelMessage[];
    },
  ): Promise<void>;
  stepCatalog(step: Step): Promise<StepCatalog>;
  takeTurnFailure(step: Step): string | undefined;
  isDefinitionFailure(error: unknown): boolean;
  isModelSelectionError(error: unknown): boolean;
}

export const NOOP_POLICY_PORT: PolicyPort = {
  async evaluateStepValues() {},
  async stepCatalog() {
    throw new Error("PolicyPort is not configured.");
  },
  takeTurnFailure() {
    return undefined;
  },
  isDefinitionFailure() {
    return false;
  },
  isModelSelectionError() {
    return false;
  },
};
