import type { EveAttributeValue } from "#shared/normalize-attributes.js";
import type { Fact, Progress } from "#protocol/session-events/facts.js";
import type { ConsumedDelivery } from "#harness/session-machine/transitions.js";
import type { AuthorizationChallenge } from "#harness/authorization.js";
import type { AuthorizationCallback } from "#shared/connection-types.js";
import type { MessageContent } from "#shared/message-content.js";

import type { SessionAuthContext, SessionCapabilities } from "#shared/session-types.js";
import type { RuntimeIdentity } from "#protocol/session-events/families/session.js";
import type { RuntimeActionResult } from "#shared/action-types.js";
import type { RuntimeModelReference } from "#runtime/agent/bootstrap.js";
import type { RuntimeModel } from "#internal/runtime-model.js";
import type { Answer } from "#shared/input.js";
import type { SandboxState } from "#sandbox/state.js";
import type { JsonObject } from "#shared/json.js";
import type { TokenUsage } from "#shared/token-usage.js";
import type { SessionStreamEvent } from "#protocol/session-event.js";
import type { SessionView } from "#protocol/session-projection/tables.js";
import type { FactPosition, Principal } from "#protocol/session-events/envelope.js";
import type { SessionUsageLimit } from "#shared/agent-definition.js";
import type { HarnessToolDefinition } from "#harness/execute-tool.js";
import type { HarnessModelMessage } from "#harness/messages.js";
import type {
  InstrumentationStepScope,
  SessionInstrumentation,
} from "#instrumentation/session-contract.js";
import type { SessionHistoryMessage } from "#internal/session-history.js";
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

export interface WrittenEvent {
  readonly event: SessionStreamEvent;
  readonly position: FactPosition;
  readonly progress: boolean;
  readonly view: SessionView;
}

export type HarnessEmitFn = HandleEventFn;

export interface StepCoordinates {
  readonly sequence: number;
  readonly stepIndex: number;
  readonly turnId: string;
}

export type HandleEventFn = (
  publication: SessionPublication,
  messages?: readonly import("ai").ModelMessage[],
) => Promise<void>;

export type StepInstrumentation = InstrumentationStepScope<HarnessSession>;

export interface KernelConfig {
  readonly steeringSignal?: AbortSignal;
  readonly abortSignal?: AbortSignal;
  readonly capabilities?: SessionCapabilities;
  readonly checkpoint?: (session: HarnessSession) => Promise<void>;
  readonly continuations?: readonly import("#execution/core/continuation-driver.js").ContinuationDriver[];
  readonly ctx: import("#context/container.js").AlsContext;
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
  readonly deferCallerSteeredClear?: boolean;
  readonly eagerToolExecution?: boolean;
  readonly handleEvent?: HandleEventFn;
  readonly hostPorts?: import("#context/core-host.js").HostPorts;
  readonly instrumentation?: SessionInstrumentation;
  readonly setAttributes?: (attributes: Record<string, EveAttributeValue>) => Promise<void>;
  readonly signInCompletions?: SignInCompletions;
  readonly typedAnswers?: boolean;
  readonly resolveModel: (reference: RuntimeModelReference) => Promise<RuntimeModel>;
  readonly runtimeIdentity?: RuntimeIdentity;
  readonly tools: HarnessToolMap;
}
