import type {
  LanguageModel,
  ModelMessage,
  SystemModelMessage,
  TelemetryOptions,
  ToolResultPart,
  ToolSet,
  UserContent,
} from "ai";

import type { ApprovalMemory } from "#approval/evaluation.js";
import type { SessionAuthContext } from "#channel/types.js";
import type { AuthorizationChallenge } from "#harness/authorization.js";
import type { CallOutcome } from "#harness/call-outcomes.js";
import type { Clearance } from "#harness/clearance.js";
import type { GenerationSteering } from "#harness/generation-steering.js";
import type { PendingResponder } from "#harness/hitl/index.js";
import type { CallsBack } from "#harness/hitl/sign-ins.js";
import type { HarnessModelMessage } from "#harness/messages.js";
import type { ProgramRun } from "#harness/session-machine/programs.js";
import type { ApprovalAsk, SuspendedStep } from "#harness/session-machine/view.js";
import type { Step } from "#harness/step/context.js";
import type { TurnInput } from "#harness/step/intake.js";
import type { RunnableTool } from "#harness/tools.js";
import type {
  CompactionState,
  HandleEventFn,
  HarnessSession,
  HarnessToolLookup,
  KernelStepCatalog,
  SessionStateMap,
  StepResult,
} from "#harness/types.js";
import type { SessionEvent } from "#protocol/session-event.js";
import type {
  InteractionRow,
  SessionView as SessionTables,
} from "#protocol/session-projection/tables.js";
import type { RuntimeActionResult, RuntimeWorkflowTaskRequest } from "#shared/action-types.js";
import type { Answer } from "#shared/input.js";
import type { JsonObject } from "#shared/json.js";
import type { PromotedTaskCall } from "#tools/task-handoff.js";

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

export interface ExecuteToolCallInput {
  readonly abortSignal: AbortSignal | undefined;
  readonly approvalMemory?: ApprovalMemory;
  readonly beforeResult?: (outcome: {
    readonly failure: Error | string | undefined;
    readonly invoked: boolean;
  }) => Promise<void>;
  readonly definition: RunnableTool;
  readonly messages: readonly ModelMessage[];
  readonly publish: HandleEventFn;
  readonly telemetry?: TelemetryOptions;
  readonly responder?: SessionAuthContext;
}

export interface CoordinationToolCall {
  readonly input: unknown;
  readonly toolCallId: string;
  readonly toolName: string;
}

export interface ProgramWorkflowCall {
  readonly callId: string;
  readonly clearance: Clearance;
  readonly input: JsonObject;
  readonly toolName: string;
}

export interface ToolPort {
  executeToolCall(
    call: { readonly callId: string; readonly input: unknown; readonly toolName: string },
    input: ExecuteToolCallInput,
    approval: "recheck" | "evaluate",
  ): Promise<CallOutcome>;
  runProgramStep(step: Step, program: ProgramRun): Promise<StepResult>;
  stopProgram(step: Step, program: ProgramRun): Promise<void>;
  collectPromotedTasks(input: {
    readonly promotedTasks: readonly PromotedTaskCall[];
    readonly session: HarnessSession;
    readonly turnId: string;
  }): {
    readonly session: HarnessSession;
    readonly workflowRequests: readonly RuntimeWorkflowTaskRequest[];
  };
  collectWorkflowCalls(input: {
    readonly clearances: Readonly<Record<string, Clearance>>;
    readonly session: HarnessSession;
    readonly toolCalls: readonly CoordinationToolCall[];
    readonly tools: HarnessToolLookup;
    readonly turnId: string;
  }): {
    readonly session: HarnessSession;
    readonly workflowRequests: readonly RuntimeWorkflowTaskRequest[];
  };
  collectProgramWorkflowCalls(
    calls: readonly ProgramWorkflowCall[],
    tools: HarnessToolLookup,
  ): readonly RuntimeWorkflowTaskRequest[];
  withOwnOutputs(tools: HarnessToolLookup): HarnessToolLookup;
  forgetFinishedRuns(
    session: HarnessSession,
    results: readonly RuntimeActionResult[],
    turnId: string,
  ): { readonly requestIds: readonly string[]; readonly session: HarnessSession };
  runtimeResultCalls(
    results: readonly RuntimeActionResult[],
    tools: HarnessToolLookup | undefined,
    programCalls?: ReadonlySet<string>,
  ): Promise<{ readonly part: ToolResultPart; readonly result: RuntimeActionResult }[]>;
}

export const NOOP_TOOL_PORT: ToolPort = {
  async executeToolCall() {
    throw new Error("ToolPort is not configured.");
  },
  async runProgramStep() {
    throw new Error("ToolPort is not configured.");
  },
  async stopProgram() {
    throw new Error("ToolPort is not configured.");
  },
  collectPromotedTasks({ session }) {
    return { session, workflowRequests: [] };
  },
  collectWorkflowCalls({ session }) {
    return { session, workflowRequests: [] };
  },
  collectProgramWorkflowCalls() {
    return [];
  },
  withOwnOutputs(tools) {
    return tools;
  },
  forgetFinishedRuns(session) {
    return { requestIds: [], session };
  },
  async runtimeResultCalls() {
    return [];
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
  stepCatalog(step: Step): Promise<KernelStepCatalog>;
  takeTurnFailure(): string | undefined;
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

export type ResponderDecision =
  | { readonly kind: "allowed" }
  | { readonly kind: "refused"; readonly reason: string }
  | { readonly kind: "failed"; readonly reason: string }
  | { readonly kind: "unavailable" }
  | { readonly kind: "sign-in"; readonly challenges: readonly AuthorizationChallenge[] };

export interface WeighResponderInput {
  readonly decision: "approve" | "deny";
  readonly pending: PendingResponder;
  readonly request: ApprovalAsk;
  readonly responseId: string;
  readonly step: SuspendedStep;
  readonly tools: () => Promise<HarnessToolLookup>;
}

export interface NotifyEndedSignInsInput {
  readonly sessionId: string;
  readonly tables: SessionTables;
  readonly events: readonly SessionEvent[];
}

export interface HitlPort {
  weighResponder(input: WeighResponderInput): Promise<ResponderDecision>;
  answerFromText(text: string, request: InteractionRow): Answer | undefined;
  callsBackFor(sessionId: string): CallsBack | undefined;
  notifyEndedSignIns(input: NotifyEndedSignInsInput): Promise<void>;
  isModelSignInName(name: string): boolean;
}

export const NOOP_HITL_PORT: HitlPort = {
  async weighResponder() {
    return { kind: "allowed" };
  },
  answerFromText() {
    return undefined;
  },
  callsBackFor() {
    return undefined;
  },
  async notifyEndedSignIns() {},
  isModelSignInName() {
    return false;
  },
};

export interface TaskPort {
  clearUnreadResults<T extends { readonly state?: SessionStateMap }>(session: T): T;
  workingTaskIds(session: Pick<HarnessSession, "state">): readonly string[];
  appendTaskContext(input: {
    readonly messages: readonly HarnessModelMessage[];
    readonly session: HarnessSession;
    readonly tools: HarnessToolLookup | (() => Promise<HarnessToolLookup>);
  }): Promise<{
    readonly messages: readonly HarnessModelMessage[];
    readonly session: HarnessSession;
  }>;
  renderFinalOutputWhileWorkingError(taskIds: readonly string[]): string;
}

export const NOOP_TASK_PORT: TaskPort = {
  clearUnreadResults(session) {
    return session;
  },
  workingTaskIds() {
    return [];
  },
  async appendTaskContext({ messages, session }) {
    return { messages: [...messages], session };
  },
  renderFinalOutputWhileWorkingError(taskIds) {
    return `Final output cannot be returned while background tasks are still working: ${taskIds.join(", ")}.`;
  },
};
