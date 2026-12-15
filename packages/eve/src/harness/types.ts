import type { EveAttributeValue } from "#shared/normalize-attributes.js";
import type { Fact, Progress } from "#protocol/session-events/facts.js";
import type { ConsumedDelivery } from "#harness/session-machine/transitions.js";
import type { AuthorizationChallenge } from "#harness/authorization.js";
import type { AuthorizationCallback } from "#shared/connection-types.js";
import type { MessageContent } from "#shared/message-content.js";

import type { ModelMessage, SystemModelMessage, TelemetryOptions } from "ai";

import type { SessionAuthContext, SessionCapabilities } from "#shared/session-types.js";
import type { RuntimeIdentity, TraceContext } from "#protocol/session-events/families/session.js";
import type { RuntimeActionResult } from "#shared/runtime-action-types.js";
import type { RuntimeModel, RuntimeModelReference } from "#shared/agent-definition.js";
import type { Answer } from "#shared/input.js";
import type { SandboxState } from "#shared/sandbox-session.js";
import type { JsonObject } from "#shared/json.js";
import type { TokenUsage } from "#shared/token-usage.js";
import type { Principal } from "#protocol/session-events/envelope.js";
import type { SessionUsageLimit } from "#shared/agent-definition.js";
import type { HarnessToolDefinition } from "#harness/execute-tool.js";
import type { HarnessModelMessage } from "#harness/messages.js";
import type { TurnPosition } from "#harness/session-machine/view.js";
import type { SessionHistoryMessage } from "#shared/session-history.js";
import type { TurnPrincipalPolicy } from "#kernel/principal.js";
import type { UploadPolicy } from "#shared/upload-policy.js";

export type SessionStateMap = Readonly<Record<string, unknown>>;

export interface SignInCompletions {
  readonly challenges: readonly AuthorizationChallenge[];
  readonly declined: ReadonlySet<string>;
}

export interface PromptMeasurement {
  readonly inputTokens: number;
  readonly promptMessageCount: number;
  readonly requestEnvelopeTokens?: number;
}

export interface CompactionState {
  readonly estimateRatio?: number;
  readonly lastKnownInputTokens?: number;
  readonly lastKnownPromptMessageCount?: number;
  readonly recentRewrite?: true;
  readonly requestEnvelopeTokens?: number;
  readonly measurementsByModel?: Readonly<Record<string, PromptMeasurement>>;
}

export interface CompactionConfig extends CompactionState {
  readonly contextWindowTokens?: number;
}

export interface HarnessSessionBase {
  readonly compaction: CompactionState;
  readonly continuationToken: string;
  readonly outputSchema?: JsonObject;
  readonly rootSessionId?: string;
  readonly sessionId: string;
  readonly sandboxState?: SandboxState;
  readonly state?: SessionStateMap;
}

export interface HarnessSession extends HarnessSessionBase {
  readonly history: HarnessModelMessage[];
}

export interface ControlDelivery {
  readonly deliveryId: string;
  readonly principal?: Principal;
}

export interface StepInput {
  readonly answers?: readonly Answer[];
  readonly message?: MessageContent;
  readonly context?: readonly string[];
  readonly history?: readonly SessionHistoryMessage[];
  readonly outputSchema?: JsonObject;
}

export interface SubmittedAnswer extends Answer {
  readonly responseId: string;
  readonly deliveryId: string;
  readonly responder?: SessionAuthContext | null;
}

export interface AuthorizationCallbackInput {
  readonly attemptId: string;
  readonly callback: AuthorizationCallback;
  readonly connectionName: string;
}

export interface HarnessStepInput extends Omit<StepInput, "answers"> {
  readonly answers?: readonly SubmittedAnswer[];
  readonly auth?: SessionAuthContext | null;
  readonly authorizationCallbacks?: readonly AuthorizationCallbackInput[];
  readonly initiator?: SessionAuthContext | null;
  readonly steeredBy?: readonly SessionAuthContext[];
  readonly runtimeActionResults?: readonly RuntimeActionResult[];
  readonly delegatedUsage?: Readonly<Record<string, TokenUsage>>;
  readonly deliveries?: readonly ConsumedDelivery[];
  readonly principalPolicy?: TurnPrincipalPolicy;
  readonly turnPolicy?: "steer" | "queue";
  readonly uploadPolicy?: UploadPolicy;
}

export interface SettledTurn {
  readonly output: unknown;
  readonly isError?: boolean;
  readonly usage?: TokenUsage;
}

type TurnHold =
  | { readonly kind: "tasks"; readonly taskIds: readonly string[] }
  | { readonly kind: "request" };

export type StepOutcome =
  | { readonly kind: "continue"; readonly checkpoint?: true }
  | { readonly kind: "waiting"; readonly hold?: TurnHold; readonly wakeAt?: number }
  | { readonly kind: "settled"; readonly turn?: SettledTurn }
  | { readonly kind: "idle" }
  | { readonly kind: "ended"; readonly output: unknown; readonly isError?: boolean };

export interface StepResult {
  readonly session: HarnessSession;
  readonly outcome: StepOutcome;
}

export type StepFn = (session: HarnessSession, input?: HarnessStepInput) => Promise<StepResult>;

export type HarnessToolMap = ReadonlyMap<string, HarnessToolDefinition>;

export type HarnessToolLookup = Pick<HarnessToolMap, "get">;

export interface ToolCallLike {
  readonly input: unknown;
  readonly toolName: string;
}

export interface ResolvedCall<T extends ToolCallLike> {
  readonly call: T;
  readonly definition: HarnessToolDefinition;
}

export type CallResolver = <T extends ToolCallLike>(toolCall: T) => ResolvedCall<T> | undefined;

declare const committedBrand: unique symbol;

export type Commit = readonly Fact[] & { readonly [committedBrand]: true };

export type SessionPublication = Commit | Progress;

export type HarnessEmitFn = HandleEventFn;

export interface StepCoordinates {
  readonly sequence: number;
  readonly stepIndex: number;
  readonly turnId: string;
}

export type HandleEventFn = (
  publication: SessionPublication,
  messages?: readonly ModelMessage[],
) => Promise<void>;

export interface StepInstrumentationSession {
  readonly sessionId: string;
  readonly state?: SessionStateMap;
}

export interface StepInstrumentationAttemptPlace {
  readonly attempt: number;
  readonly runId: string;
  readonly stepIndex?: number;
  readonly turnId?: string;
}

export interface StepInstrumentationModelCallStartEvent {
  readonly callId: string;
  readonly instructions?: unknown;
  readonly messages: readonly unknown[];
  readonly tools?: readonly unknown[];
}

export interface StepInstrumentationModelCallEndEvent {
  readonly callId: string;
  readonly content?: readonly unknown[];
  readonly providerMetadata?: Readonly<Record<string, unknown>>;
}

export interface StepInstrumentationAttempt {
  readonly onLanguageModelCallStart: (event: StepInstrumentationModelCallStartEvent) => void;
  readonly onLanguageModelCallEnd: (event: StepInstrumentationModelCallEndEvent) => void;
  readonly telemetry: TelemetryOptions | undefined;
}

export interface StepInstrumentationPreambleInput {
  readonly sequence: number;
  readonly sessionStarted: boolean;
  readonly traceContext?: TraceContext;
  readonly turnId?: string;
}

export interface StepInstrumentationRuntimeContextInput {
  readonly attempt: number;
  readonly emissionState: TurnPosition;
  readonly environment: string;
  readonly modelInput: {
    readonly instructions: string | SystemModelMessage | readonly SystemModelMessage[] | undefined;
    readonly messages: readonly ModelMessage[];
  };
  readonly session: HarnessSession;
}

export interface StepInstrumentation<TSession = HarnessSession> {
  readonly gatewayTraceContextHeaders?: () => Record<string, string> | undefined;
  readonly suppressGatewayTranscripts?: boolean;
  readonly createHandleEvent: (input: {
    readonly handleEvent?: HandleEventFn;
    readonly isFrameworkTool?: (name: string) => boolean;
  }) => HandleEventFn | undefined;
  readonly prepareAttempt: (
    input: StepInstrumentationAttemptPlace & {
      readonly isFrameworkTool?: (name: string) => boolean;
      readonly runtimeContext?: Readonly<Record<string, unknown>>;
    },
  ) => StepInstrumentationAttempt;
  readonly preparePreamble: (
    input: StepInstrumentationPreambleInput,
  ) => Promise<TraceContext | undefined>;
  readonly recordError: (error: unknown) => void;
  readonly resolveRuntimeContext: (
    input: StepInstrumentationRuntimeContextInput,
  ) => Record<string, unknown> | undefined;
  readonly session: TSession;
  readonly setTurnId: (turnId: string) => void;
  readonly traceContext?: TraceContext;
}

export interface SessionInstrumentation {
  readonly installAiSdkWarningLogger: () => void;
  readonly runStep: <TSession extends StepInstrumentationSession, TResult>(
    input: {
      readonly environment: string;
      readonly eveVersion: string;
      readonly hasInput: boolean;
      readonly session: TSession;
    },
    execute: (scope: StepInstrumentation<TSession>) => Promise<TResult>,
  ) => Promise<TResult>;
}

export interface BackgroundTasksPort {
  readonly appendContext: (input: {
    readonly messages: readonly HarnessModelMessage[];
    readonly observeOutput?: import("#execution/core/background-tasks.js").TaskOutputObserver;
    readonly outputContext: import("#execution/core/background-tasks.js").ToolModelOutputContextFactory;
    readonly session: HarnessSession;
    readonly tools: HarnessToolLookup | (() => Promise<HarnessToolLookup>);
  }) => Promise<{
    readonly messages: readonly HarnessModelMessage[];
    readonly session: HarnessSession;
  }>;
  readonly workingError: (workingTasks: readonly string[]) => string;
}

export interface CompactionPort {
  readonly compact: (
    runtime: import("#execution/core/step-session.js").StepRuntime,
    store: import("#execution/core/step-session.js").SessionStore,
  ) => Promise<StepResult>;
  readonly turnInput: (messages: readonly HarnessModelMessage[]) => HarnessModelMessage | undefined;
  readonly tokenCount: (
    messages: readonly ModelMessage[],
    config: CompactionState,
    requestEnvelopeTokens?: number,
    previousEnvelopeTokens?: number,
  ) => number;
  readonly beforeCall: (
    runtime: import("#execution/core/step-session.js").StepRuntime,
    store: import("#execution/core/step-session.js").SessionStore,
    input: {
      readonly messages: readonly HarnessModelMessage[];
      readonly promptMessages: readonly HarnessModelMessage[];
      readonly model: import("ai").LanguageModel;
      readonly reference: RuntimeModelReference;
      readonly renew?: (rejection: unknown) => Promise<void>;
      readonly requestEnvelopeTokens: number;
      readonly request: {
        readonly instructions: string | SystemModelMessage | SystemModelMessage[] | undefined;
        readonly tools?: import("ai").ToolSet;
      };
      readonly snapshot?: {
        readonly instructions: readonly import("#shared/harness-definition.js").InstructionBlock[];
        readonly tools: Readonly<
          Record<string, import("#shared/harness-definition.js").HarnessTool>
        >;
      };
      readonly overflow?: true;
    },
  ) => Promise<HarnessModelMessage[] | undefined>;
  readonly nativeFor: (model: {
    readonly provider: string;
    readonly modelId: string;
  }) => import("#execution/model-port/model-profile.js").NativeCompactionProfile | undefined;
  readonly prepareNative: (
    profile: import("#execution/model-port/model-profile.js").ModelProfile,
    request: {
      readonly messages: readonly ModelMessage[];
      readonly providerOptions: Record<string, JsonObject> | undefined;
    },
  ) => {
    readonly messages: ModelMessage[];
    readonly providerOptions: Record<string, JsonObject> | undefined;
  };
  readonly warnUnreadable: (
    profile: import("#execution/model-port/model-profile.js").ModelProfile,
    messages: readonly ModelMessage[],
    model: { readonly provider: string; readonly modelId: string },
  ) => string | undefined;
  readonly measure: (
    config: CompactionState,
    measured: {
      readonly promptMessages?: readonly ModelMessage[];
      readonly inputTokens?: number;
      readonly modelId: string;
      readonly promptMessageCount?: number;
      readonly requestEnvelopeTokens?: number;
    },
  ) => CompactionState;
}

export interface HitlPort {
  readonly admit: (
    runtime: import("#execution/core/step-session.js").StepRuntime,
    store: import("#execution/core/step-session.js").SessionStore,
    input: HarnessStepInput | undefined,
    options: { readonly takeQueued: boolean },
  ) => Promise<import("#execution/hitl/intake.js").HumanInputIntake>;
  readonly apply: (
    runtime: import("#execution/core/step-session.js").StepRuntime,
    store: import("#execution/core/step-session.js").SessionStore,
    decided: import("#execution/hitl/intake.js").HumanDecisions,
  ) => Promise<StepResult | undefined>;
  readonly memory: (
    store: Pick<import("#execution/core/step-session.js").SessionStore, "view">,
  ) => import("#approval/evaluation.js").ApprovalMemory;
  readonly defer: (
    store: import("#execution/core/step-session.js").SessionStore,
    input: HarnessStepInput | undefined,
  ) => Promise<HarnessStepInput>;
  readonly budget: (
    runtime: import("#execution/core/step-session.js").StepRuntime,
    store: import("#execution/core/step-session.js").SessionStore,
    messages: readonly ModelMessage[],
  ) => Promise<StepResult | undefined>;
  readonly queue: (
    store: import("#execution/core/step-session.js").SessionStore,
    input: HarnessStepInput | undefined,
    turnOnly?: boolean,
  ) => Promise<void>;
  readonly park: (
    runtime: import("#execution/core/step-session.js").StepRuntime,
    store: import("#execution/core/step-session.js").SessionStore,
    step: {
      readonly event: StepCoordinates;
      readonly messages: readonly ModelMessage[];
      readonly tools: HarnessToolLookup;
      readonly endsTurn?: true;
      readonly excludedTools?: readonly string[];
      readonly extendHistory?: readonly ModelMessage[];
      readonly program?: { readonly callId: string };
    },
    batch: {
      readonly asks?: readonly import("#harness/session-machine/view.js").ApprovalAsk[];
      readonly clearances?: Readonly<Record<string, import("#harness/clearance.js").Clearance>>;
      readonly continuations?: readonly import("#kernel/continuation.js").ToolContinuation[];
      readonly promoted?: readonly import("#tools/task-handoff.js").PromotedTaskCall[];
      readonly signIns?: readonly import("#execution/tool-port/call-executor.js").ToolSignIn[];
      readonly workflowCalls?: readonly import("#execution/tool-port/coordination.js").CoordinationToolCall[];
    },
  ) => Promise<StepResult>;
  readonly settle: (
    runtime: import("#execution/core/step-session.js").StepRuntime,
    store: import("#execution/core/step-session.js").SessionStore,
    intake: Extract<import("#execution/hitl/intake.js").HumanInputIntake, { readonly kind: "run" }>,
  ) => Promise<import("#execution/hitl/intake.js").HumanDecisions>;
  readonly signIn: (
    runtime: import("#execution/core/step-session.js").StepRuntime,
    store: import("#execution/core/step-session.js").SessionStore,
    signIn: {
      readonly challenges: readonly AuthorizationChallenge[];
      readonly calls?: readonly import("#harness/inline-tool-authorization.js").StoppedCall[];
    },
  ) => Promise<StepResult>;
}

export interface KernelConfig {
  readonly steeringSignal?: AbortSignal;
  readonly abortSignal?: AbortSignal;
  readonly backgroundTasks?: BackgroundTasksPort;
  readonly capabilities?: SessionCapabilities;
  readonly checkpoint?: (session: HarnessSession) => Promise<void>;
  readonly compaction?: CompactionPort;
  readonly continuations?: readonly import("#execution/core/continuation-driver.js").ContinuationDriver[];
  readonly ctx: import("#context/container.js").AlsContext;
  readonly hitl?: HitlPort;
  readonly now?: () => number;
  readonly environment?: string;
  readonly eveVersion?: string;
  readonly sessionUsageLimit?: SessionUsageLimit;
  readonly externalUsage?: (
    sessionId: string,
  ) => Promise<import("#shared/token-usage.js").TokenUsage | undefined>;
  readonly control?: (
    runtime: import("#execution/core/step-session.js").StepRuntime,
    store: import("#execution/core/step-session.js").SessionStore,
  ) => Promise<StepResult>;
  readonly controlDelivery?: ControlDelivery;
  readonly defaultSettings?: import("#execution/core/effective-agent-config.js").AgentSettings;
  readonly deferCallerSteeredClear?: boolean;
  readonly eagerToolExecution?: boolean;
  readonly handleEvent?: HandleEventFn;
  readonly harness: import("#definitions/harness/stack.js").HarnessStack;
  readonly hostPorts?: import("#context/core-host.js").HostPorts;
  readonly instrumentation?: SessionInstrumentation;
  readonly setAttributes?: (attributes: Record<string, EveAttributeValue>) => Promise<void>;
  readonly signInCompletions?: SignInCompletions;
  readonly typedAnswers?: boolean;
  readonly resolveModel: (reference: RuntimeModelReference) => Promise<RuntimeModel>;
  readonly runtimeIdentity?: RuntimeIdentity;
}
