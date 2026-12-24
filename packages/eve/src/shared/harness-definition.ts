import type { SessionFrame } from "#dynamic/session-frame.js";
import type { ErrorInfo, Principal } from "#protocol/session-events/envelope.js";
import type {
  InteractionKind,
  InteractionRequest,
  InteractionSubject,
} from "#protocol/session-events/families/interaction.js";
import type {
  AgentReasoningDefinition,
  AnthropicPromptCacheTtl,
  PublicAgentDynamicModelResult,
  PublicAgentStaticModelDefinition,
} from "#shared/agent-definition.js";
import type { EveModelMessage } from "#shared/eve-message.js";
import type { HookEvent, HookEventType } from "#shared/hook-events.js";
import type { JsonObject, JsonValue } from "#shared/json.js";
import type { SandboxSession } from "#shared/sandbox-session.js";
import type { SessionAuthContext } from "#shared/session-types.js";
import type { DynamicToolEntry } from "#tools/definition.js";
import type { ToolModelOutput } from "#tools/model-output.js";
import { isBrandedToolEntry as isBrandedTool } from "#shared/dynamic-sentinel.js";
import { assertWebSearchToolName, isBrandedWebSearchTool } from "#shared/web-search.js";
import {
  normalizeInstructionsInput,
  type InstructionBlock,
  type InstructionsInput,
} from "#shared/instructions.js";

export { CompactionOverflowError } from "#shared/compaction.js";
export {
  normalizeInstructionsInput,
  type InstructionBlock,
  type InstructionsInput,
} from "#shared/instructions.js";
export {
  isModelCallError,
  type ModelCallError,
  type ModelErrorReason,
} from "#shared/model-error.js";

const HARNESS: unique symbol = Symbol.for("eve:harness");
const HARNESS_STAGES: unique symbol = Symbol.for("eve:harness-stages");
export { isBrandedToolEntry as isBrandedTool } from "#shared/dynamic-sentinel.js";

export const HARNESS_STAGE = {
  admitLengthCalls: 1 << 12,
  call: 1 << 0,
  compact: 1 << 1,
  instructions: 1 << 3,
  interactionOpen: 1 << 14,
  interactionRespond: 1 << 15,
  model: 1 << 4,
  next: 1 << 5,
  on: 1 << 6,
  request: 1 << 8,
  scheduleToolCalls: 1 << 11,
  selectTools: 1 << 9,
  steerWork: 1 << 13,
  toolResult: 1 << 10,
  tools: 1 << 7,
  turnContext: 1 << 2,
} as const;

export type InternalHarnessStage = keyof typeof HARNESS_STAGE;
/** Named lifecycle stage supported by a harness layer. */
export type HarnessStage = Exclude<keyof HarnessDefinition, "use">;

/** Controls whether a tool is exposed directly to the model or deferred behind directory discovery. */
export type ToolVisibility = "direct" | "deferred";

/** Summary of a tool visible inside a harness stage. */
export interface HarnessTool {
  readonly name: string;
  readonly description: string;
  readonly visibility: ToolVisibility;
  readonly source?: string;
  readonly startsTasks?: boolean;
}

/** Catalog entry describing a tool in a {@link ToolDirectory}. */
export interface ToolDirectoryEntry {
  readonly name: string;
  readonly description: string;
  readonly visibility: ToolVisibility;
  readonly source?: string;
  readonly inputSchema?: JsonObject;
  readonly outputSchema?: JsonObject;
}

/** Logical namespace grouping entries inside a {@link ToolDirectory}. */
export interface ToolDirectoryNamespace {
  readonly name: string;
  readonly description: string;
  readonly kind: string;
}

/** Filter criteria passed to {@link ToolDirectory.list}. */
export interface ToolDirectoryFilter {
  readonly visibility?: ToolVisibility;
  readonly namespace?: string;
  readonly query?: string;
}

/** Read-only view of all tools and namespaces available on the current step. */
export interface ToolDirectory {
  readonly entries: readonly ToolDirectoryEntry[];
  readonly namespaces: readonly ToolDirectoryNamespace[];
  has(name: string): boolean;
  list(filter?: ToolDirectoryFilter): Promise<readonly ToolDirectoryEntry[]>;
  describe(name: string): Promise<ToolDirectoryEntry | undefined>;
}

const EMPTY_ARRAY: readonly never[] = /*#__PURE__*/ Object.freeze([]);

export const EMPTY_TOOL_DIRECTORY: ToolDirectory = /*#__PURE__*/ Object.freeze({
  describe: async () => undefined,
  entries: EMPTY_ARRAY,
  has: () => false,
  list: async () => EMPTY_ARRAY,
  namespaces: EMPTY_ARRAY,
});

/** Prompt-caching capabilities resolved for the active model. */
export interface HarnessModelPromptCache {
  readonly anthropic?: { readonly ttl?: AnthropicPromptCacheTtl };
  readonly gateway?: boolean;
  readonly experimentalCacheAwareWaits?: boolean;
}

/** Immutable metadata snapshot of the active model on a step. */
export interface HarnessModelSnapshot {
  readonly id: string;
  readonly provider?: string;
  readonly contextWindowTokens?: number;
  readonly maxOutputTokens?: number;
  readonly reasoning?: AgentReasoningDefinition;
  readonly promptCache?: HarnessModelPromptCache;
}

/**
 * Tool selection constraint passed to a model call.
 * `"required"` requires at least one tool in `request.tools`, and `{ tool }` must name a tool present in `request.tools`.
 */
export type HarnessToolChoice = "auto" | "none" | "required" | { readonly tool: string };

/**
 * Timeout overrides (in milliseconds) passed to a model call.
 * `firstChunkMs` and `chunkMs` default to 600,000 ms (10 minutes); `totalMs` has no default cap.
 * All values must be positive finite numbers at most `2_147_483_647` ms.
 */
export interface HarnessCallTimeout {
  /** Maximum time in milliseconds to wait for the first streamed model chunk before timing out (max `2_147_483_647`). */
  readonly firstChunkMs?: number;
  /** Maximum time in milliseconds to wait between consecutive streamed model chunks before timing out (max `2_147_483_647`). */
  readonly chunkMs?: number;
  /** Maximum total wall-clock time in milliseconds allowed for the entire model call attempt before timing out (max `2_147_483_647`). */
  readonly totalMs?: number;
}

/** Model call option overrides shared across harness requests and calls. */
export interface HarnessModelOptions {
  readonly reasoning?: AgentReasoningDefinition;
  readonly maxOutputTokens?: number | null;
  readonly providerOptions?: Readonly<Record<string, JsonObject>>;
  /** Constrains how the model selects tools on this call. */
  readonly toolChoice?: HarnessToolChoice;
  /** Stream timeout overrides for this model call. */
  readonly timeout?: HarnessCallTimeout;
}

/** Declarative prompt-caching intent attached to a {@link HarnessRequest}. */
export interface HarnessPromptCacheIntent {
  readonly mode?: "auto" | "off";
  readonly ttl?: AnthropicPromptCacheTtl;
}

/** Model request payload shaped by harness `request` stages before dispatch. */
export interface HarnessRequest extends HarnessModelOptions {
  readonly headers?: Readonly<Record<string, string>> | undefined;
  readonly instructions: readonly InstructionBlock[];
  readonly messages: readonly EveModelMessage[];
  readonly promptCache?: HarnessPromptCacheIntent;
  readonly tools: Readonly<Record<string, HarnessTool>>;
}

/** Snapshot of a single background task tracked in the current session. */
export interface HarnessTaskEntry {
  readonly id: string;
  readonly tool: string;
  readonly label?: string;
  readonly status: "working" | "waiting_on_person" | "idle";
  readonly waitingOn?: readonly string[];
}

/** Snapshot of active and idle background tasks for the current session. */
export interface HarnessTasksSnapshot {
  readonly working: readonly HarnessTaskEntry[];
  readonly idle: readonly HarnessTaskEntry[];
  readonly pendingResults: number;
  readonly finalReplyOnly?: boolean;
}

/** Base read-only context passed to harness observers and stages. */
export interface HarnessObserverContext extends SessionFrame {
  readonly abortSignal?: AbortSignal;
  readonly input: string;
  readonly history: readonly EveModelMessage[];
  readonly tasks?: HarnessTasksSnapshot;
}

/** Context passed to a harness `model` stage. */
export interface HarnessModelContext extends HarnessObserverContext {
  readonly purpose: "turn" | "compaction";
  readonly turnModel?: HarnessModelSnapshot;
}

/** Context passed to a harness `selectTools` stage. */
export interface HarnessToolsContext extends HarnessObserverContext {
  readonly isSubagent?: boolean;
  readonly model: HarnessModelSnapshot | undefined;
  readonly namespaces: readonly ToolDirectoryNamespace[];
  /** Lists available lazy tools matching an optional directory filter. */
  listLazy(filter?: ToolDirectoryFilter): Promise<readonly ToolDirectoryEntry[]>;
  /** Resolves a lazy tool by name into a {@link HarnessTool} handle for direct exposure. */
  resolveLazy(name: string): Promise<HarnessTool | undefined>;
}

/** Context passed to a harness `instructions` stage. */
export interface HarnessInstructionsContext extends HarnessObserverContext {
  readonly model: HarnessModelSnapshot | undefined;
  readonly tools: Readonly<Record<string, HarnessTool>>;
}

/** Context passed to stages that run after instructions are resolved. */
export interface HarnessContext extends HarnessInstructionsContext {
  readonly abortSignal?: AbortSignal;
  readonly instructions: readonly InstructionBlock[];
}

/** Request parameters for auxiliary model calls inside a `compact` stage. */
export interface HarnessCompactionCallRequest extends HarnessModelOptions {
  readonly messages: readonly EveModelMessage[];
  readonly model?: PublicAgentStaticModelDefinition;
  readonly instructions?: InstructionsInput;
  readonly promptCache?: "turn" | "none";
  readonly tools?: "turn";
}

/** Result of an auxiliary model call executed during compaction. */
export interface HarnessCompactionCallResult {
  readonly messages: EveModelMessage[];
  readonly text: string;
  readonly finishReason: string;
}

/** Provider-native compaction hooks available to a `compact` stage. */
export interface HarnessNativeCompaction {
  isEnabled(): Promise<boolean>;
  compact(options?: {
    readonly threshold?: number;
  }): Promise<readonly EveModelMessage[] | undefined>;
  preserveNativeRecords(
    summarize: (
      ctx: HarnessCompactContext,
    ) => Promise<readonly EveModelMessage[] | undefined> | readonly EveModelMessage[] | undefined,
  ): Promise<readonly EveModelMessage[] | undefined>;
}

/** Token estimation ratios tracked across compaction passes. */
export interface HarnessCompactionTuning {
  readonly estimateRatio: number;
  readonly recompacting: boolean;
  readonly summaryRatio: number;
}

/** Context passed to a harness `compact` stage. */
export interface HarnessCompactContext extends HarnessContext {
  readonly changeId?: string;
  readonly model: HarnessModelSnapshot;
  readonly native?: HarnessNativeCompaction;
  readonly getSandbox?: (options?: {
    readonly start?: boolean;
  }) => Promise<SandboxSession | undefined>;
  readonly requested: boolean;
  readonly overflow: boolean;
  /** Exact projected conversation messages of the triggering model step. */
  readonly promptMessages?: readonly EveModelMessage[];
  readonly tokens: number;
  readonly fixedTokens: number;
  readonly threshold?: number;
  readonly triggerInputTokens?: number | null;
  readonly tuning?: HarnessCompactionTuning;
  estimate(messages: readonly EveModelMessage[]): number;
  call(request: HarnessCompactionCallRequest): Promise<HarnessCompactionCallResult>;
  readonly abortSignal: AbortSignal;
}

/** Function signature for a harness `compact` stage. */
export type HarnessCompactionStrategy = (
  ctx: HarnessCompactContext,
  below: Below<readonly EveModelMessage[] | undefined>,
) => Maybe<readonly EveModelMessage[] | undefined>;

/** Completed or failed tool call record visible to a harness `next` stage. */
export interface HarnessNextCall {
  readonly callId: string;
  readonly tool: string;
  readonly input: unknown;
  readonly output?: unknown;
  readonly error?: string;
  readonly status: "completed" | "failed" | "denied" | "cancelled";
  readonly tag?: string;
}

/** Summary of the most recent model step provided to a harness `next` stage. */
export interface HarnessLastStep {
  readonly text: string;
  readonly finishReason: string;
  readonly toolCalls: readonly {
    readonly callId?: string;
    readonly tool: string;
    readonly input: unknown;
  }[];
  readonly endedTurn?: boolean;
  readonly invalidToolCalls?: readonly {
    readonly callId: string;
    readonly toolName: string;
    readonly error?: string;
  }[];
  readonly providerExecutedToolCalls?: readonly {
    readonly callId: string;
    readonly toolName: string;
  }[];
  readonly usage?: {
    readonly inputTokens?: number;
    readonly outputTokens?: number;
    readonly reasoningTokens?: number;
    readonly cacheReadTokens?: number;
    readonly cacheWriteTokens?: number;
  };
}

/** Decision returned by a harness `next` stage directing the turn loop. */
export type HarnessAction =
  | {
      readonly model: true | { readonly message?: string | EveModelMessage };
      readonly call?: never;
      readonly cancel?: never;
      readonly settle?: never;
      readonly fail?: never;
      readonly wait?: never;
    }
  | {
      readonly call: readonly {
        readonly tool: string;
        readonly input?: unknown;
        readonly tag?: string;
      }[];
      readonly model?: never;
      readonly cancel?: never;
      readonly settle?: never;
      readonly fail?: never;
      readonly wait?: never;
    }
  | {
      readonly settle: string | { readonly text?: string; readonly value?: JsonValue };
      readonly model?: never;
      readonly call?: never;
      readonly cancel?: never;
      readonly fail?: never;
      readonly wait?: never;
    }
  | {
      readonly fail: string | { readonly code?: string; readonly message: string };
      readonly model?: never;
      readonly call?: never;
      readonly cancel?: never;
      readonly settle?: never;
      readonly wait?: never;
    }
  | {
      readonly cancel: string;
      readonly model?: never;
      readonly call?: never;
      readonly settle?: never;
      readonly fail?: never;
      readonly wait?: never;
    }
  | {
      readonly wait: "tasks";
      readonly model?: never;
      readonly call?: never;
      readonly cancel?: never;
      readonly settle?: never;
      readonly fail?: never;
    };

/** Context passed to a harness `next` stage. */
export interface HarnessNextContext extends HarnessObserverContext {
  readonly reason: "input" | "model" | "call" | "tasks";
  readonly calls: readonly HarnessNextCall[];
  readonly lastStep: HarnessLastStep | undefined;
  readonly continuations: number;
}

/** Observer handlers registered on a harness layer's `on` stage. */
export type HarnessOn = {
  readonly [K in HookEventType]?: (
    event: HookEvent<K>,
    ctx: HarnessObserverContext,
  ) => void | Promise<void>;
};

/** Continuation invoking the next inner harness layer for a stage. */
export type Below<T> = () => Promise<T>;

type Maybe<T> = T | Promise<T>;

/** Stateful announcement emitted into conversation history when its value changes between requests. */
export interface HarnessAnnouncement {
  readonly key: string;
  readonly value: string;
  readonly initial?: string;
  readonly kind?: "context.instruction" | "context.state";
  readonly metadata?: Readonly<Record<string, JsonValue>>;
  readonly placement?: "before_input" | "after_input";
  render(previous: string | undefined): string | undefined;
}

/** Announcement value or request-derived factory passed to {@link HarnessRequestContext.announce}. */
export type HarnessAnnouncementInput =
  | HarnessAnnouncement
  | ((request: HarnessRequest) => HarnessAnnouncement | undefined);

/** Context passed to a harness `request` stage. */
export interface HarnessRequestContext extends HarnessContext {
  readonly model: HarnessModelSnapshot;
  readonly purpose: "turn" | "compaction";
  readonly step: number;
  readonly attempt: number;
  readonly toolDirectory: ToolDirectory;
  readonly attachments?: RequestAttachments;
  announce(announcement: HarnessAnnouncementInput): void;
}

/** Metadata view of an attachment passed to a {@link RenderAttachment} callback. */
export type AttachmentView =
  | Readonly<{
      source: "user" | "tool";
      storage: "sandbox";
      path: string;
      filename?: string;
      mediaType: string;
      size: number;
      canInline: boolean;
    }>
  | Readonly<{
      source: "user" | "tool";
      storage: "blob" | "inline";
      filename?: string;
      mediaType: string;
      size: number;
      canInline: boolean;
    }>;

/** Lazy byte reader passed to {@link RenderAttachment}, returning `null` when the backing bytes are unavailable. */
export type AttachmentByteReader = () => Promise<Uint8Array | null>;

/** Rendering decision returned by {@link RenderAttachment} for a single attachment. */
export type AttachmentRenderDecision =
  | { readonly kind: "note"; readonly text: string }
  | {
      readonly kind: "inline";
      readonly label?: string;
      readonly fallback: string;
      /** Inline bytes even when `file.canInline` is `false`, subject to the host inline byte ceiling. */
      readonly force?: boolean;
    };

/** Callback that decides how an attachment is rendered into an outgoing model request. */
export type RenderAttachment = (
  file: AttachmentView,
  read: AttachmentByteReader,
) => AttachmentRenderDecision | Promise<AttachmentRenderDecision>;

/** Attachment rendering controls exposed on {@link HarnessRequestContext.attachments}. */
export interface RequestAttachments {
  /** Registers a renderer invoked for each attachment materialized on the outgoing model request. */
  renderWith(render: RenderAttachment): void;
}

/** File storage controls exposed on {@link HarnessToolResultContext.storage}. */
export interface ToolOutputFileStorageControl {
  /** Selects whether inline file parts returned by a tool are staged to the sandbox or kept inline in history. */
  setInlineFileStorage(mode: "sandbox" | "inline"): void;
}

/** Outcome classification of a settled tool call passed to a `toolResult` stage. */
export type HarnessToolResultOutcome = "ok" | "error" | "denied";

/** Context passed to a harness `toolResult` stage before committing tool output to history. */
export interface HarnessToolResultContext extends HarnessObserverContext {
  readonly callId: string;
  readonly toolName: string;
  /** Arguments supplied to the tool call, when available. */
  readonly toolInput?: unknown;
  readonly authoredProjection: boolean;
  readonly outcome: HarnessToolResultOutcome;
  /** Structured failure details recorded for a failed tool call (`outcome === "error"`). */
  readonly error?: ErrorInfo;
  readonly storage?: ToolOutputFileStorageControl;
}

export interface ScheduledToolCallInput {
  readonly toolCallId: string;
  readonly toolName: string;
  readonly input: unknown;
}

export interface ToolCallScheduleDirective {
  readonly lock?: string;
  readonly eager?: boolean;
}

export type ToolCallScheduleResult =
  | readonly (ToolCallScheduleDirective | undefined)[]
  | Readonly<Record<string, ToolCallScheduleDirective | undefined>>;

export type LengthCallAdmissionResult = boolean | readonly string[];

export interface HarnessToolScheduleContext {
  readonly step: number;
  readonly model: HarnessModelSnapshot | undefined;
  readonly session: {
    readonly id: string;
    readonly turnId?: string;
  };
  readonly state: Readonly<Record<string, unknown>>;
}

/** Per-attempt overrides passed to `below(override)` inside a harness `call` stage. */
export interface HarnessCallOverrides extends HarnessModelOptions {
  readonly model?: PublicAgentStaticModelDefinition;
  readonly instructions?: InstructionsInput;
  readonly messages?: readonly EveModelMessage[];
  readonly tools?: Readonly<Record<string, HarnessTool>>;
}

interface HarnessCallContextBase {
  readonly abortSignal?: AbortSignal;
  readonly estimatedInputTokens?: number;
  readonly hasEmittedOutput: boolean;
  readonly model: HarnessModelSnapshot;
  readonly request: HarnessRequest;
  readonly sessionId: string;
  readonly step: number;
  readonly tasks?: HarnessTasksSnapshot;
  readonly turnId: string;
}

/** Context passed to a harness `call` stage during a turn model call. */
export interface HarnessTurnCallContext extends HarnessCallContextBase {
  readonly purpose: "turn";
  compact(options?: { readonly overflow?: boolean }): Promise<boolean>;
  rewriteHistory(fn: (messages: readonly EveModelMessage[]) => readonly EveModelMessage[]): void;
}

/** Context passed to a harness `call` stage during a compaction model call. */
export interface HarnessCompactionCallContext extends HarnessCallContextBase {
  readonly purpose: "compaction";
}

/** Union of turn and compaction contexts passed to a harness `call` stage. */
export type HarnessCallContext = HarnessTurnCallContext | HarnessCompactionCallContext;

/** Authoring shape for a single composable harness layer passed to {@link defineHarness}. */
export interface HarnessDefinition {
  readonly use?: readonly Harness[];
  readonly tools?: Readonly<Record<string, DynamicToolEntry>>;
  readonly model?: (
    ctx: HarnessModelContext,
    below: Below<PublicAgentDynamicModelResult | undefined>,
  ) => Maybe<PublicAgentDynamicModelResult | undefined>;
  readonly selectTools?: (
    ctx: HarnessToolsContext,
    below: Below<Readonly<Record<string, HarnessTool>>>,
  ) => Maybe<Readonly<Record<string, HarnessTool>>>;
  readonly instructions?:
    | InstructionsInput
    | ((
        ctx: HarnessInstructionsContext,
        below: Below<readonly InstructionBlock[]>,
      ) => Maybe<InstructionsInput>);
  readonly turnContext?: (
    ctx: HarnessContext,
    below: Below<readonly EveModelMessage[]>,
  ) => Maybe<readonly EveModelMessage[]>;
  readonly compact?: HarnessCompactionStrategy;
  readonly request?: (
    ctx: HarnessRequestContext,
    below: Below<HarnessRequest>,
  ) => Maybe<HarnessRequest>;
  readonly call?: <TResult>(
    ctx: HarnessCallContext,
    below: (override?: HarnessCallOverrides) => Promise<TResult>,
  ) => Promise<TResult>;
  readonly toolResult?: (
    ctx: HarnessToolResultContext,
    below: Below<ToolModelOutput>,
  ) => Maybe<ToolModelOutput>;
  readonly steerWork?: (
    ctx: HarnessSteerWorkContext,
    below: Below<SteerWorkDecision>,
  ) => Maybe<SteerWorkDecision>;
  readonly interaction?: HarnessInteractionStage;
  readonly next?: (ctx: HarnessNextContext, below: Below<HarnessAction>) => Maybe<HarnessAction>;
  readonly on?: HarnessOn;
}

/** Context passed to a harness `interaction.open` handler before an interaction is opened. */
export interface HarnessInteractionOpenContext extends HarnessObserverContext {
  readonly interactionId: string;
  readonly kind: InteractionKind;
  readonly subject: InteractionSubject;
  readonly isSubagent?: boolean;
  readonly toolName?: string;
  readonly toolInput?: unknown;
}

/** Shaped interaction opening returned by a harness `interaction.open` handler. */
export interface HarnessInteractionOpening {
  readonly request: InteractionRequest;
  readonly data?: JsonValue;
  readonly expiresAt?: string;
  readonly acceptsTypedAnswers?: boolean;
}

/** Context passed to a harness `interaction.respond` handler when authorizing a response. */
export interface HarnessInteractionRespondContext extends HarnessObserverContext {
  readonly interactionId: string;
  readonly kind: InteractionKind;
  readonly request: InteractionRequest;
  readonly responder: Principal;
  readonly initiator?: Principal;
  readonly answer: unknown;
  readonly toolName?: string;
  readonly toolInput?: unknown;
}

/** Authorization decision returned by a harness `interaction.respond` handler. */
export type HarnessInteractionRespondDecision =
  | { readonly status: "allowed" }
  | { readonly status: "rejected"; readonly reason: string };

/** Lifecycle handlers for shaping outgoing interactions and authorizing incoming responses. */
export interface HarnessInteractionStage {
  readonly open?: (
    ctx: HarnessInteractionOpenContext,
    below: Below<HarnessInteractionOpening>,
  ) => Maybe<HarnessInteractionOpening>;
  readonly respond?: (
    ctx: HarnessInteractionRespondContext,
    below: Below<HarnessInteractionRespondDecision>,
  ) => Maybe<HarnessInteractionRespondDecision>;
}

/**
 * Policy decision returned by a harness `steerWork` stage when a steering message arrives
 * during in-flight foreground work: `"keep"` finishes in the foreground, `"cancel"` aborts
 * or interrupts it, `"background"` detaches it into a background task (falling back to the
 * work's default steering policy when detaching is unavailable), or
 * `{ action: "background", fallback }` specifies the fallback explicitly.
 */
export type SteerWorkDecision =
  | "keep"
  | "cancel"
  | "background"
  | { readonly action: "background"; readonly fallback: "keep" | "cancel" };

/** Context passed to a harness `steerWork` stage when a steering message arrives during foreground work. */
export interface HarnessSteerWorkContext {
  readonly callId: string;
  readonly canBackground: boolean;
  readonly elapsedMs?: number;
  readonly incomingAuth: SessionAuthContext | null;
  readonly isCrossPrincipal: boolean;
  readonly kind: "resumable" | "workflow";
  readonly toolName: string;
  readonly workingTaskCount: number;
}

export interface InternalHarnessDefinition extends HarnessDefinition {
  readonly scheduleToolCalls?: (
    ctx: HarnessToolScheduleContext,
    calls: readonly ScheduledToolCallInput[],
  ) => Maybe<ToolCallScheduleResult>;
  readonly admitLengthCalls?: (
    ctx: HarnessToolScheduleContext,
    completeCalls: readonly ScheduledToolCallInput[],
  ) => Maybe<LengthCallAdmissionResult>;
}

/** Compiled, immutable harness value produced by {@link defineHarness}. */
export interface Harness {
  readonly [HARNESS]: true;
  readonly layers: readonly HarnessDefinition[];
}

interface InternalHarness extends Harness {
  readonly [HARNESS_STAGES]: number;
}

/** Mount specification for an agent harness: a {@link Harness} wrapping defaults, `{ replace }` replacing defaults, or `false` disabling operational defaults. */
export type HarnessMount = Harness | { readonly replace: Harness } | false;

const STAGES: ReadonlySet<string> = /*#__PURE__*/ new Set([
  ...Object.keys(HARNESS_STAGE).filter(
    (key) => key !== "interactionOpen" && key !== "interactionRespond",
  ),
  "interaction",
]);
const INTERNAL_STAGES: ReadonlySet<string> = /*#__PURE__*/ new Set([
  "admitLengthCalls",
  "scheduleToolCalls",
]);
const STAGE_TYPES: Readonly<Record<string, readonly string[]>> = {
  instructions: ["function", "string"],
  interaction: ["object"],
  on: ["object"],
  tools: ["object"],
};

export function stagesOf(definition: HarnessDefinition | InternalHarnessDefinition): number {
  let mask = 0;
  const record = definition as Readonly<Record<string, unknown>>;
  for (const key in HARNESS_STAGE) {
    if (key === "interactionOpen" || key === "interactionRespond") continue;
    if (record[key] !== undefined) mask |= HARNESS_STAGE[key as InternalHarnessStage];
  }
  if (definition.interaction?.open !== undefined) mask |= HARNESS_STAGE.interactionOpen;
  if (definition.interaction?.respond !== undefined) mask |= HARNESS_STAGE.interactionRespond;
  return mask;
}

export function activeStagesOf(harness: Harness): number {
  return (harness as Partial<InternalHarness>)[HARNESS_STAGES] ?? 0;
}

function buildHarness(
  definition:
    | InternalHarnessDefinition
    | Harness
    | readonly (InternalHarnessDefinition | Harness)[],
  allowInternal: boolean,
): Harness {
  let activeStages = 0;
  const layers = (Array.isArray(definition) ? definition : [definition]).flatMap(
    (entry: InternalHarnessDefinition | Harness) => {
      if (isHarness(entry)) {
        activeStages |= activeStagesOf(entry);
        return entry.layers;
      }
      const layer = check(entry, allowInternal);
      activeStages |= stagesOf(layer);
      for (const child of layer.use ?? []) activeStages |= activeStagesOf(child);
      return [layer as HarnessDefinition];
    },
  );
  return { [HARNESS]: true, [HARNESS_STAGES]: activeStages, layers } as InternalHarness;
}

/** Defines a composable harness from a layer definition, an existing harness, or an ordered list of layers (outermost first). */
export function defineHarness(
  definition: HarnessDefinition | Harness | readonly (HarnessDefinition | Harness)[],
): Harness {
  return buildHarness(definition, false);
}

export function defineInternalHarness(
  definition:
    | InternalHarnessDefinition
    | Harness
    | readonly (InternalHarnessDefinition | Harness)[],
): Harness {
  return buildHarness(definition, true);
}

export function visitHarnessLayers(
  layers: readonly HarnessDefinition[],
  onLayer: (layer: HarnessDefinition) => void,
): void {
  for (const layer of layers) {
    onLayer(layer);
    if (layer.use !== undefined) {
      for (const child of layer.use) visitHarnessLayers(child.layers, onLayer);
    }
  }
}

/** Type guard checking whether an unknown value is a {@link Harness} created with {@link defineHarness}. */
export function isHarness(value: unknown): value is Harness {
  return typeof value === "object" && value !== null && HARNESS in value;
}

export function resolveHarnessMount(mount: HarnessMount | undefined): {
  readonly harness: Harness | undefined;
  readonly replaceDefaults: boolean;
} {
  if (mount === undefined) return { harness: undefined, replaceDefaults: false };
  if (mount === false) return { harness: undefined, replaceDefaults: true };
  if (isHarness(mount)) return { harness: mount, replaceDefaults: false };
  if (
    typeof mount === "object" &&
    mount !== null &&
    "replace" in mount &&
    isHarness(mount.replace)
  ) {
    return { harness: mount.replace, replaceDefaults: true };
  }
  throw new Error(
    "A harness mount must be a defineHarness() value, { replace: defineHarness(...) }, or false.",
  );
}

function typeOf(value: unknown): string {
  return value === null ? "null" : Array.isArray(value) ? "array" : typeof value;
}

function check(
  definition: InternalHarnessDefinition,
  allowInternal: boolean,
): InternalHarnessDefinition {
  if (typeof definition !== "object" || definition === null) {
    throw new Error("defineHarness() takes a layer object, a harness, or an array of them.");
  }
  for (const [key, value] of Object.entries(definition)) {
    if (key === "use" || value === undefined) continue;
    if (!STAGES.has(key) || (!allowInternal && INTERNAL_STAGES.has(key))) {
      const list = [...STAGES]
        .filter((stage) => allowInternal || !INTERNAL_STAGES.has(stage))
        .join(", ");
      throw new Error(
        `A harness layer has no "${key}" stage. Stages: ${list}; layer options: use.`,
      );
    }
    if (key === "instructions") {
      if (typeof value === "function") continue;
      if (typeof value === "string" || Array.isArray(value)) {
        normalizeInstructionsInput(value as InstructionsInput, 'Harness layer "instructions"');
        continue;
      }
      throw new Error(
        `Harness layer "instructions" must be of type function, string, or array; got ${typeOf(value)}.`,
      );
    }
    const types = STAGE_TYPES[key] ?? ["function"];
    if (value === null || Array.isArray(value) || !types.includes(typeof value)) {
      throw new Error(
        `Harness layer "${key}" must be of type ${types.join(" or ")}; got ${typeOf(value)}.`,
      );
    }
  }
  if (definition.tools !== undefined) {
    for (const [name, tool] of Object.entries(definition.tools)) {
      if (tool === undefined) continue;
      if (isBrandedWebSearchTool(tool)) {
        assertWebSearchToolName(name);
        continue;
      }
      if (!isBrandedTool(tool)) {
        throw new Error(
          `Harness layer "tools.${name}" must be a defineTool() or webSearch() definition.`,
        );
      }
    }
  }
  if (definition.interaction !== undefined) {
    for (const [key, handler] of Object.entries(definition.interaction)) {
      if (handler === undefined) continue;
      if (key !== "open" && key !== "respond") {
        throw new Error(
          `Harness layer "interaction" has no "${key}" handler. Handlers: open, respond.`,
        );
      }
      if (typeof handler !== "function") {
        throw new Error(
          `Harness layer "interaction.${key}" must be of type function; got ${typeOf(handler)}.`,
        );
      }
    }
  }
  if (
    definition.use !== undefined &&
    (!Array.isArray(definition.use) || definition.use.some((item) => !isHarness(item)))
  ) {
    throw new Error('Harness layer "use" must be an array of defineHarness() values.');
  }
  return Object.freeze({
    ...definition,
    ...(definition.interaction !== undefined && {
      interaction: Object.freeze({ ...definition.interaction }),
    }),
  });
}
