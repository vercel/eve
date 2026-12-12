import type { SessionContext } from "#context/session-context.js";
import type { SessionFrame } from "#dynamic/session-frame.js";
import type {
  AgentReasoningDefinition,
  PublicAgentDynamicModelResult,
  PublicAgentStaticModelDefinition,
} from "#shared/agent-definition.js";
import type { EveMessage } from "#shared/eve-message.js";
import type { HookEvent, HookEventType } from "#shared/hook-events.js";
import type { JsonObject } from "#shared/json.js";

export {
  isModelCallError,
  type ModelCallError,
  type ModelErrorReason,
} from "#shared/model-error.js";

const HARNESS: unique symbol = Symbol.for("eve:harness");
const TOOL_BRAND = Symbol.for("eve:tool-brand");

export function isBrandedTool(value: unknown): boolean {
  return (
    typeof value === "object" &&
    value !== null &&
    (value as Record<symbol, unknown>)[TOOL_BRAND] === true
  );
}

export const HARNESS_STAGE = {
  call: 1 << 0,
  compact: 1 << 1,
  instructions: 1 << 3,
  model: 1 << 4,
  next: 1 << 5,
  on: 1 << 6,
  provideTools: 1 << 7,
  request: 1 << 8,
  tools: 1 << 9,
  turnContext: 1 << 2,
} as const;

export type HarnessStage = keyof typeof HARNESS_STAGE;

/** Ordered system instruction block with an optional prompt-cache breakpoint hint. */
export interface InstructionBlock {
  readonly text: string;
  readonly cacheControl?: true;
}

/** Static or returned instruction input accepted by harness stages and call overrides. */
export type InstructionsInput = string | readonly (string | InstructionBlock)[];

export function normalizeInstructionsInput(
  input: InstructionsInput,
  label = "instructions",
): readonly InstructionBlock[] {
  if (typeof input === "string") {
    return input === "" ? [] : [{ text: input }];
  }
  if (!Array.isArray(input)) {
    throw new Error(
      `${label} must be a string or an array of strings or instruction blocks; got ${input === null ? "null" : typeof input}.`,
    );
  }
  const blocks: InstructionBlock[] = [];
  for (let i = 0; i < input.length; i += 1) {
    const entry: unknown = input[i];
    if (typeof entry === "string") {
      if (entry !== "") blocks.push({ text: entry });
      continue;
    }
    if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
      throw new Error(
        `${label}[${i}] must be a string or { text, cacheControl? } instruction block; got ${entry === null ? "null" : Array.isArray(entry) ? "array" : typeof entry}.`,
      );
    }
    const candidate = entry as { readonly text?: unknown; readonly cacheControl?: unknown };
    if (typeof candidate.text !== "string") {
      throw new Error(
        `${label}[${i}].text must be a string; got ${candidate.text === null ? "null" : typeof candidate.text}.`,
      );
    }
    if (candidate.cacheControl !== undefined && candidate.cacheControl !== true) {
      throw new Error(`${label}[${i}].cacheControl must be true when provided.`);
    }
    if (candidate.text === "") continue;
    blocks.push(
      candidate.cacheControl === true
        ? { cacheControl: true, text: candidate.text }
        : { text: candidate.text },
    );
  }
  return blocks;
}

/** Executable tool definition accepted by {@link HarnessDefinition.provideTools}, preserving type inference across mixed tool maps. */
export interface HarnessProvidedTool {
  readonly description: string;
  readonly inputSchema: unknown;
  readonly execute: (...args: never[]) => unknown;
}

/** Public tool menu entry visible to harness stages. */
export interface HarnessTool {
  readonly name: string;
  readonly description: string;
  readonly deferred: boolean;
}

/** Read-only snapshot of the effective model for a turn or compaction step. */
export interface HarnessModelSnapshot {
  readonly id: string;
  readonly provider?: string;
  readonly contextWindowTokens?: number;
  readonly maxOutputTokens?: number;
  readonly reasoning?: AgentReasoningDefinition;
}

/** Shared generation options supported on requests, call overrides, and compaction calls. */
export interface HarnessModelOptions {
  readonly reasoning?: AgentReasoningDefinition;
  readonly maxOutputTokens?: number | null;
  readonly providerOptions?: Readonly<Record<string, JsonObject>>;
}

/** Assembled model request projected by the `request` stage and inspected by `call`. */
export interface HarnessRequest extends HarnessModelOptions {
  readonly instructions: readonly InstructionBlock[];
  readonly messages: readonly EveMessage[];
  readonly tools: Readonly<Record<string, HarnessTool>>;
}

/** Read-only context passed to `on` event observers and extended by stage contexts. */
export interface HarnessObserverContext extends SessionFrame {
  readonly input: string;
  readonly history: readonly EveMessage[];
}

/** Read-only context passed to the `model` stage. */
export interface HarnessModelContext extends HarnessObserverContext {
  readonly purpose: "turn" | "compaction";
  readonly turnModel?: HarnessModelSnapshot;
}

/** Read-only context passed to the `tools` stage. */
export interface HarnessToolsContext extends HarnessObserverContext {
  readonly model: HarnessModelSnapshot | undefined;
}

/** Read-only context passed to the `instructions` stage. */
export interface HarnessInstructionsContext extends HarnessToolsContext {
  readonly tools: Readonly<Record<string, HarnessTool>>;
}

/** Full turn-level context passed to `turnContext` and extended by `compact`, `request`, and `next`. */
export interface HarnessContext extends HarnessInstructionsContext {
  readonly instructions: readonly InstructionBlock[];
  readonly getSandbox: SessionContext["getSandbox"];
}

/** Request payload accepted by {@link HarnessCompactContext.call}. */
export interface HarnessCompactionCallRequest extends HarnessModelOptions {
  readonly messages: readonly EveMessage[];
  readonly model?: PublicAgentStaticModelDefinition;
  readonly instructions?: InstructionsInput;
  readonly tools?: "turn";
}

/** Result returned by {@link HarnessCompactContext.call}. */
export interface HarnessCompactionCallResult {
  readonly messages: EveMessage[];
  readonly text: string;
  readonly finishReason: string;
}

/** Context passed to the `compact` stage. */
export interface HarnessCompactContext extends HarnessContext {
  readonly model: HarnessModelSnapshot;
  readonly requested: boolean;
  readonly overflow: boolean;
  readonly tokens: number;
  readonly fixedTokens: number;
  estimate(messages: readonly EveMessage[]): number;
  call(request: HarnessCompactionCallRequest): Promise<HarnessCompactionCallResult>;
  readonly abortSignal: AbortSignal;
}

/** Compaction stage callback returning replacement history or `undefined` for no change. */
export type HarnessCompactionStrategy = (
  ctx: HarnessCompactContext,
  below: Below<readonly EveMessage[] | undefined>,
) => Maybe<readonly EveMessage[] | undefined>;

/** Settled tool call outcome visible to the `next` stage. */
export interface HarnessNextCall {
  readonly callId: string;
  readonly tool: string;
  readonly input: unknown;
  readonly output?: unknown;
  readonly error?: string;
  readonly status: "completed" | "failed" | "denied" | "cancelled";
  readonly tag?: string;
}

/** Summary of the most recent model step visible to the `next` stage. */
export interface HarnessLastStep {
  readonly text: string;
  readonly finishReason: string;
  readonly toolCalls: readonly { readonly tool: string; readonly input: unknown }[];
  readonly hasOutputSchema?: boolean;
  readonly deliveredFinalOutput?: boolean;
  readonly endedTurn?: boolean;
}

/** Next-step decision returned by the `next` stage. */
export type HarnessAction =
  | { readonly model: true | { readonly message?: string | EveMessage } }
  | {
      readonly call: readonly {
        readonly tool: string;
        readonly input?: unknown;
        readonly tag?: string;
      }[];
    }
  | { readonly settle: string | { readonly text?: string } }
  | { readonly fail: string | { readonly message: string } }
  | { readonly wait: "tasks" };

/** Context passed to the `next` stage. */
export interface HarnessNextContext extends HarnessContext {
  readonly reason: "input" | "model" | "call" | "tasks";
  readonly calls: readonly HarnessNextCall[];
  readonly lastStep: HarnessLastStep | undefined;
  readonly continuations: number;
  readonly workingTasks: readonly string[];
}

/** Map of read-only committed event observers for the `on` stage. */
export type HarnessOn = {
  readonly [K in HookEventType]?: (
    event: HookEvent<K>,
    ctx: HarnessObserverContext,
  ) => void | Promise<void>;
};

/** Delegates a stage evaluation to the next layer below. */
export type Below<T> = () => Promise<T>;

type Maybe<T> = T | Promise<T>;

/** Context passed to the `request` stage on each provider attempt. */
export interface HarnessRequestContext extends HarnessContext {
  readonly model: HarnessModelSnapshot;
  readonly purpose: "turn" | "compaction";
  readonly step: number;
  readonly attempt: number;
}

/** Per-attempt overrides passed to `below(overrides?)` inside the `call` stage. */
export interface HarnessCallOverrides extends HarnessModelOptions {
  readonly model?: PublicAgentStaticModelDefinition;
  readonly instructions?: InstructionsInput;
  readonly messages?: readonly EveMessage[];
  readonly tools?: Readonly<Record<string, HarnessTool>>;
}

interface HarnessCallContextBase {
  readonly abortSignal?: AbortSignal;
  readonly estimatedInputTokens?: number;
  readonly hasEmittedOutput: boolean;
  readonly model: HarnessModelSnapshot;
  readonly request: HarnessRequest;
  readonly sessionId: string;
  readonly turnId: string;
}

/** Context passed to the `call` stage for turn model operations. */
export interface HarnessTurnCallContext extends HarnessCallContextBase {
  readonly purpose: "turn";
  compact(options?: { readonly overflow?: boolean }): Promise<boolean>;
  rewriteHistory(fn: (messages: readonly EveMessage[]) => readonly EveMessage[]): void;
}

/** Context passed to the `call` stage for compaction model operations. */
export interface HarnessCompactionCallContext extends HarnessCallContextBase {
  readonly purpose: "compaction";
}

/** Context passed to the `call` stage, discriminated by `purpose`. */
export type HarnessCallContext = HarnessTurnCallContext | HarnessCompactionCallContext;

/** Single policy layer definition accepted by {@link defineHarness}. */
export interface HarnessDefinition {
  readonly use?: readonly Harness[];
  readonly extends?: false;
  readonly provideTools?: Readonly<Record<string, HarnessProvidedTool>>;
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
    below: Below<readonly EveMessage[]>,
  ) => Maybe<readonly EveMessage[]>;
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

/** Opaque composable policy harness returned by {@link defineHarness}. */
export interface Harness {
  readonly [HARNESS]: true;
}

export interface InternalHarness extends Harness {
  readonly activeStages: number;
  readonly layers: readonly HarnessDefinition[];
}

export function harnessInternals(harness: Harness): InternalHarness {
  return harness as InternalHarness;
}

const STAGES: ReadonlySet<string> = new Set(Object.keys(HARNESS_STAGE));
const STAGE_LIST = [...STAGES].join(", ");
const STAGE_TYPES: Readonly<Record<string, readonly string[]>> = {
  instructions: ["function", "string"],
  on: ["object"],
  provideTools: ["object"],
};

export function stagesOf(definition: HarnessDefinition): number {
  let mask = 0;
  for (const key in HARNESS_STAGE) {
    if (definition[key as HarnessStage] !== undefined) mask |= HARNESS_STAGE[key as HarnessStage];
  }
  return mask;
}

/** Composes one or more policy layers into an opaque {@link Harness}. */
export function defineHarness(
  definition: HarnessDefinition | Harness | readonly (HarnessDefinition | Harness)[],
): Harness {
  let activeStages = 0;
  const layers = (Array.isArray(definition) ? definition : [definition]).flatMap(
    (entry: HarnessDefinition | Harness) => {
      if (isHarness(entry)) {
        const internal = harnessInternals(entry);
        activeStages |= internal.activeStages;
        return internal.layers;
      }
      const layer = check(entry);
      activeStages |= stagesOf(layer);
      for (const child of layer.use ?? []) activeStages |= harnessInternals(child).activeStages;
      return [layer];
    },
  );
  visitHarnessLayers(layers, "");
  const built: InternalHarness = { [HARNESS]: true, activeStages, layers };
  return built;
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
          walk(harnessInternals(layer.use[j]!).layers, childPath);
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

function check(definition: HarnessDefinition): HarnessDefinition {
  if (typeof definition !== "object" || definition === null) {
    throw new Error("defineHarness() takes a layer object, a harness, or an array of them.");
  }
  for (const [key, value] of Object.entries(definition)) {
    if (key === "use" || key === "extends") continue;
    if (!STAGES.has(key)) {
      throw new Error(
        `A harness layer has no "${key}" stage. Stages: ${STAGE_LIST}; layer options: use, extends.`,
      );
    }
    if (key === "instructions" && value !== undefined) {
      if (typeof value === "function") continue;
      if (typeof value === "string" || Array.isArray(value)) {
        normalizeInstructionsInput(value as InstructionsInput, 'Harness layer "instructions"');
        continue;
      }
      throw new Error(
        `Harness layer "instructions" must be of type function, string, or array; got ${value === null ? "null" : typeof value}.`,
      );
    }
    const types = STAGE_TYPES[key] ?? ["function"];
    if (
      value !== undefined &&
      (value === null || Array.isArray(value) || !types.includes(typeof value))
    ) {
      throw new Error(
        `Harness layer "${key}" must be of type ${types.join(" or ")}; got ${value === null ? "null" : Array.isArray(value) ? "array" : typeof value}.`,
      );
    }
  }
  if (definition.provideTools !== undefined) {
    for (const [name, tool] of Object.entries(definition.provideTools)) {
      if (tool === undefined) continue;
      if (!isBrandedTool(tool)) {
        throw new Error(`Harness layer "provideTools.${name}" must be a defineTool() definition.`);
      }
    }
  }
  if (definition.extends !== undefined && definition.extends !== false) {
    throw new Error(
      'Harness layer "extends" only accepts false, which drops eve\'s defaults below the layer. Omit it to keep them.',
    );
  }
  if (definition.use !== undefined) {
    if (!Array.isArray(definition.use) || definition.use.some((item) => !isHarness(item))) {
      throw new Error('Harness layer "use" must be an array of defineHarness() values.');
    }
  }
  return Object.freeze({ ...definition });
}
