import type { SessionFrame } from "#dynamic/session-frame.js";
import type {
  AgentReasoningDefinition,
  AnthropicPromptCacheTtl,
  PublicAgentDynamicModelResult,
  PublicAgentStaticModelDefinition,
} from "#shared/agent-definition.js";
import type { EveModelMessage } from "#shared/eve-message.js";
import type { HookEvent, HookEventType } from "#shared/hook-events.js";
import type { JsonObject, JsonValue } from "#shared/json.js";
import type { DynamicToolEntry } from "#tools/definition.js";
import type { ToolModelOutput } from "#tools/model-output.js";
import { isBrandedToolEntry as isBrandedTool } from "#shared/dynamic-sentinel.js";
import {
  normalizeInstructionsInput,
  type InstructionBlock,
  type InstructionsInput,
} from "#shared/instructions.js";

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
export { isBrandedToolEntry as isBrandedTool } from "#shared/dynamic-sentinel.js";

export const HARNESS_STAGE = {
  admitLengthCalls: 1 << 12,
  call: 1 << 0,
  compact: 1 << 1,
  instructions: 1 << 3,
  model: 1 << 4,
  next: 1 << 5,
  on: 1 << 6,
  projectToolOutput: 1 << 10,
  provideTools: 1 << 7,
  request: 1 << 8,
  scheduleToolCalls: 1 << 11,
  tools: 1 << 9,
  turnContext: 1 << 2,
} as const;

export type HarnessStage = keyof typeof HARNESS_STAGE;

export type ToolVisibility = "direct" | "hidden";

export interface HarnessTool {
  readonly name: string;
  readonly description: string;
  readonly visibility: ToolVisibility;
  readonly source?: string;
  readonly startsTasks?: boolean;
}

export interface ToolDirectoryEntry {
  readonly name: string;
  readonly description: string;
  readonly visibility: ToolVisibility;
  readonly source?: string;
  readonly inputSchema?: JsonObject;
  readonly outputSchema?: JsonObject;
}

export interface ToolDirectoryNamespace {
  readonly name: string;
  readonly description: string;
  readonly kind: string;
}

export interface ToolDirectoryFilter {
  readonly visibility?: ToolVisibility;
  readonly namespace?: string;
  readonly query?: string;
}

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

export interface HarnessModelPromptCache {
  readonly anthropic?: { readonly ttl?: AnthropicPromptCacheTtl };
  readonly gateway?: boolean;
  readonly experimentalCacheAwareWaits?: boolean;
}

export interface HarnessModelSnapshot {
  readonly id: string;
  readonly provider?: string;
  readonly contextWindowTokens?: number;
  readonly maxOutputTokens?: number;
  readonly reasoning?: AgentReasoningDefinition;
  readonly promptCache?: HarnessModelPromptCache;
}

export interface HarnessModelOptions {
  readonly reasoning?: AgentReasoningDefinition;
  readonly maxOutputTokens?: number | null;
  readonly providerOptions?: Readonly<Record<string, JsonObject>>;
}

export interface HarnessPromptCacheIntent {
  readonly mode?: "auto" | "off";
  readonly ttl?: AnthropicPromptCacheTtl;
}

export interface HarnessRequest extends HarnessModelOptions {
  readonly instructions: readonly InstructionBlock[];
  readonly messages: readonly EveModelMessage[];
  readonly promptCache?: HarnessPromptCacheIntent;
  readonly tools: Readonly<Record<string, HarnessTool>>;
}

export interface HarnessTaskEntry {
  readonly id: string;
  readonly tool: string;
  readonly label?: string;
  readonly status: "working" | "waiting_on_person" | "idle";
  readonly waitingOn?: readonly string[];
}

export interface HarnessTasksSnapshot {
  readonly working: readonly HarnessTaskEntry[];
  readonly idle: readonly HarnessTaskEntry[];
  readonly pendingResults: number;
  readonly finalReplyOnly?: boolean;
}

export interface HarnessObserverContext extends SessionFrame {
  readonly input: string;
  readonly history: readonly EveModelMessage[];
  readonly tasks?: HarnessTasksSnapshot;
}

export interface HarnessModelContext extends HarnessObserverContext {
  readonly purpose: "turn" | "compaction";
  readonly turnModel?: HarnessModelSnapshot;
}

export interface HarnessToolsContext extends HarnessObserverContext {
  readonly isSubagent?: boolean;
  readonly model: HarnessModelSnapshot | undefined;
  readonly namespaces: readonly ToolDirectoryNamespace[];
  resolveLazy(name: string): Promise<HarnessTool | undefined>;
}

export interface HarnessInstructionsContext extends HarnessObserverContext {
  readonly model: HarnessModelSnapshot | undefined;
  readonly tools: Readonly<Record<string, HarnessTool>>;
}

export interface HarnessContext extends HarnessInstructionsContext {
  readonly instructions: readonly InstructionBlock[];
}

export interface HarnessCompactionCallRequest extends HarnessModelOptions {
  readonly messages: readonly EveModelMessage[];
  readonly model?: PublicAgentStaticModelDefinition;
  readonly instructions?: InstructionsInput;
  readonly tools?: "turn";
}

export interface HarnessCompactionCallResult {
  readonly messages: EveModelMessage[];
  readonly text: string;
  readonly finishReason: string;
}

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

export interface HarnessCompactionTuning {
  readonly estimateRatio: number;
  readonly recompacting: boolean;
  readonly summaryRatio: number;
}

export interface HarnessCompactContext extends HarnessContext {
  readonly model: HarnessModelSnapshot;
  readonly native?: HarnessNativeCompaction;
  readonly requested: boolean;
  readonly overflow: boolean;
  readonly tokens: number;
  readonly fixedTokens: number;
  readonly threshold?: number;
  readonly tuning?: HarnessCompactionTuning;
  estimate(messages: readonly EveModelMessage[]): number;
  call(request: HarnessCompactionCallRequest): Promise<HarnessCompactionCallResult>;
  readonly abortSignal: AbortSignal;
}

export type HarnessCompactionStrategy = (
  ctx: HarnessCompactContext,
  below: Below<readonly EveModelMessage[] | undefined>,
) => Maybe<readonly EveModelMessage[] | undefined>;

export interface HarnessNextCall {
  readonly callId: string;
  readonly tool: string;
  readonly input: unknown;
  readonly output?: unknown;
  readonly error?: string;
  readonly status: "completed" | "failed" | "denied" | "cancelled";
  readonly tag?: string;
}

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

export type HarnessAction =
  | { readonly model: true | { readonly message?: string | EveModelMessage } }
  | {
      readonly call: readonly {
        readonly tool: string;
        readonly input?: unknown;
        readonly tag?: string;
      }[];
    }
  | { readonly settle: string | { readonly text?: string; readonly value?: JsonValue } }
  | { readonly fail: string | { readonly code?: string; readonly message: string } }
  | { readonly wait: "tasks" };

export interface HarnessNextContext extends HarnessObserverContext {
  readonly reason: "input" | "model" | "call" | "tasks";
  readonly calls: readonly HarnessNextCall[];
  readonly lastStep: HarnessLastStep | undefined;
  readonly continuations: number;
}

export type HarnessOn = {
  readonly [K in HookEventType]?: (
    event: HookEvent<K>,
    ctx: HarnessObserverContext,
  ) => void | Promise<void>;
};

export type Below<T> = () => Promise<T>;

type Maybe<T> = T | Promise<T>;

export interface HarnessAnnouncement {
  readonly key: string;
  readonly value: string;
  readonly initial?: string;
  readonly kind?: "context.instruction" | "context.state";
  readonly metadata?: Readonly<Record<string, JsonValue>>;
  readonly placement?: "before_input" | "after_input";
  render(previous: string | undefined): string | undefined;
}

export type HarnessAnnouncementInput =
  | HarnessAnnouncement
  | ((request: HarnessRequest) => HarnessAnnouncement | undefined);

export interface HarnessRequestContext extends HarnessContext {
  readonly model: HarnessModelSnapshot;
  readonly purpose: "turn" | "compaction";
  readonly step: number;
  readonly attempt: number;
  readonly toolDirectory: ToolDirectory;
  announce(announcement: HarnessAnnouncementInput): void;
}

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

export type AttachmentRenderDecision =
  | { readonly kind: "note"; readonly text: string }
  | { readonly kind: "inline"; readonly label?: string; readonly fallback: string };

export type RenderAttachment = (file: AttachmentView) => AttachmentRenderDecision;

export interface RequestAttachments {
  renderWith(render: RenderAttachment): void;
}

export interface ToolOutputFileStorageControl {
  setInlineFileStorage(mode: "sandbox" | "inline"): void;
}

export type HarnessToolOutputOutcome = "ok" | "error" | "denied";

export interface HarnessProjectToolOutputContext extends HarnessObserverContext {
  readonly callId: string;
  readonly toolName: string;
  readonly authoredProjection: boolean;
  readonly outcome: HarnessToolOutputOutcome;
  readonly storage?: ToolOutputFileStorageControl;
}

export interface InternalHarnessRequestContext extends HarnessRequestContext {
  readonly attachments?: RequestAttachments;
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

export interface HarnessTurnCallContext extends HarnessCallContextBase {
  readonly purpose: "turn";
  compact(options?: { readonly overflow?: boolean }): Promise<boolean>;
  rewriteHistory(fn: (messages: readonly EveModelMessage[]) => readonly EveModelMessage[]): void;
}

export interface HarnessCompactionCallContext extends HarnessCallContextBase {
  readonly purpose: "compaction";
}

export type HarnessCallContext = HarnessTurnCallContext | HarnessCompactionCallContext;

export interface HarnessDefinition {
  readonly use?: readonly Harness[];
  readonly extends?: false;
  readonly provideTools?: Readonly<Record<string, DynamicToolEntry>>;
  readonly model?: (
    ctx: HarnessModelContext,
    below: Below<PublicAgentDynamicModelResult | undefined>,
  ) => Maybe<PublicAgentDynamicModelResult | undefined>;
  readonly tools?: (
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
  readonly next?: (ctx: HarnessNextContext, below: Below<HarnessAction>) => Maybe<HarnessAction>;
  readonly on?: HarnessOn;
}

export interface InternalHarnessDefinition extends Omit<HarnessDefinition, "request"> {
  readonly request?: (
    ctx: InternalHarnessRequestContext,
    below: Below<HarnessRequest>,
  ) => Maybe<HarnessRequest>;
  readonly projectToolOutput?: (
    ctx: HarnessProjectToolOutputContext,
    below: Below<ToolModelOutput>,
  ) => Maybe<ToolModelOutput>;
  readonly scheduleToolCalls?: (
    ctx: HarnessToolScheduleContext,
    calls: readonly ScheduledToolCallInput[],
  ) => Maybe<ToolCallScheduleResult>;
  readonly admitLengthCalls?: (
    ctx: HarnessToolScheduleContext,
    completeCalls: readonly ScheduledToolCallInput[],
  ) => Maybe<LengthCallAdmissionResult>;
}

export interface Harness {
  readonly [HARNESS]: true;
  readonly activeStages: number;
  readonly layers: readonly HarnessDefinition[];
}

const STAGES: ReadonlySet<string> = /*#__PURE__*/ new Set(Object.keys(HARNESS_STAGE));
const INTERNAL_STAGES: ReadonlySet<string> = /*#__PURE__*/ new Set([
  "admitLengthCalls",
  "projectToolOutput",
  "scheduleToolCalls",
]);
const STAGE_TYPES: Readonly<Record<string, readonly string[]>> = {
  instructions: ["function", "string"],
  on: ["object"],
  provideTools: ["object"],
};

export function stagesOf(definition: HarnessDefinition | InternalHarnessDefinition): number {
  let mask = 0;
  const record = definition as Readonly<Record<string, unknown>>;
  for (const key in HARNESS_STAGE) {
    if (record[key] !== undefined) mask |= HARNESS_STAGE[key as HarnessStage];
  }
  return mask;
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
        activeStages |= entry.activeStages;
        return entry.layers;
      }
      const layer = check(entry, allowInternal);
      activeStages |= stagesOf(layer);
      for (const child of layer.use ?? []) activeStages |= child.activeStages;
      return [layer as HarnessDefinition];
    },
  );
  visitHarnessLayers(layers, "");
  return { [HARNESS]: true, activeStages, layers };
}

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
  prefix: string,
  onLayer?: (layer: HarnessDefinition) => void,
  initialTerminalPath?: string,
): string | undefined {
  let terminalPath = initialTerminalPath;
  const fail = (laterPath: string): never => {
    throw new Error(
      `A harness layer with \`extends: false\` at ${terminalPath} has nothing below it, so it must be the last layer of its stack (found later sibling at ${laterPath}).`,
    );
  };
  const walk = (list: readonly HarnessDefinition[], base: string): void => {
    for (let i = 0; i < list.length; i += 1) {
      const layer = list[i]!;
      const itemPath = list.length === 1 ? base : `${base}[${i}]`;
      if (terminalPath !== undefined) fail(itemPath);
      onLayer?.(layer);
      if (layer.use !== undefined) {
        for (let j = 0; j < layer.use.length; j += 1) {
          const childPath = itemPath === "" ? `use[${j}]` : `${itemPath}.use[${j}]`;
          if (terminalPath !== undefined) fail(childPath);
          walk(layer.use[j]!.layers, childPath);
        }
      }
      if (terminalPath === undefined && layer.extends === false) {
        terminalPath = itemPath === "" ? "root" : itemPath;
      }
    }
  };
  walk(layers, prefix);
  return terminalPath;
}

export function isHarness(value: unknown): value is Harness {
  return typeof value === "object" && value !== null && HARNESS in value;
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
    if (key === "use" || key === "extends" || value === undefined) continue;
    if (!STAGES.has(key) || (!allowInternal && INTERNAL_STAGES.has(key))) {
      const list = [...STAGES]
        .filter((stage) => allowInternal || !INTERNAL_STAGES.has(stage))
        .join(", ");
      throw new Error(
        `A harness layer has no "${key}" stage. Stages: ${list}; layer options: use, extends.`,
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
  if (definition.provideTools !== undefined) {
    for (const [name, tool] of Object.entries(definition.provideTools)) {
      if (tool !== undefined && !isBrandedTool(tool)) {
        throw new Error(`Harness layer "provideTools.${name}" must be a defineTool() definition.`);
      }
    }
  }
  if (definition.extends !== undefined && definition.extends !== false) {
    throw new Error(
      'Harness layer "extends" only accepts false, which drops eve\'s defaults below the layer. Omit it to keep them.',
    );
  }
  if (
    definition.use !== undefined &&
    (!Array.isArray(definition.use) || definition.use.some((item) => !isHarness(item)))
  ) {
    throw new Error('Harness layer "use" must be an array of defineHarness() values.');
  }
  return Object.freeze({ ...definition });
}
