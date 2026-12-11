import type { ModelMessage } from "ai";

import type { SessionFrame } from "#dynamic/session-frame.js";
import type { HookEvent, HookEventType } from "#shared/hook-events.js";
import type {
  AgentReasoningDefinition,
  PublicAgentDynamicModelResult,
  PublicAgentStaticModelDefinition,
} from "#shared/agent-definition.js";
import {
  copyCompactionInternals,
  type CompactionCallRequest,
  type CompactionCallResult,
  type CompactionContext,
  type CompactionStrategy,
} from "#shared/compaction-strategy.js";
import type { StoredHistoryMessage } from "#shared/history-message.js";
import type { JsonObject } from "#shared/json.js";
import type { DynamicToolEntry } from "#tools/dynamic.js";

const HARNESS: unique symbol = Symbol.for("eve:harness");
const TOOL_BRAND = Symbol.for("eve:tool-brand");

export const HARNESS_STAGE = {
  call: 1 << 0,
  compact: 1 << 1,
  context: 1 << 2,
  instructions: 1 << 3,
  model: 1 << 4,
  next: 1 << 5,
  on: 1 << 6,
  provideTools: 1 << 7,
  request: 1 << 8,
  tools: 1 << 9,
} as const;

export type HarnessStage = keyof typeof HARNESS_STAGE;

export interface HarnessTool {
  readonly name: string;
  readonly description: string;
  readonly deferred: boolean;
}

export interface HarnessModelSnapshot {
  readonly id: string;
  readonly provider?: string;
  readonly contextWindowTokens?: number;
  readonly maxOutputTokens?: number;
  readonly reasoning?: AgentReasoningDefinition;
}

export interface HarnessRequest {
  readonly instructions: readonly string[];
  readonly messages: readonly ModelMessage[];
  readonly tools: Readonly<Record<string, HarnessTool>>;
  readonly providerOptions?: Record<string, JsonObject>;
}

export interface HarnessObserverContext extends SessionFrame {
  readonly input: string;
  readonly history: readonly ModelMessage[];
}

export interface HarnessModelContext extends HarnessObserverContext {
  readonly purpose: "turn" | "compaction";
  readonly turnModel?: HarnessModelSnapshot;
}

export interface HarnessToolsContext extends HarnessObserverContext {
  readonly model: HarnessModelSnapshot | undefined;
}

export interface HarnessInstructionsContext extends HarnessToolsContext {
  readonly tools: Readonly<Record<string, HarnessTool>>;
}

export interface HarnessContext extends HarnessInstructionsContext {
  readonly instructions: readonly string[];
}

export interface HarnessCompactContext extends Omit<HarnessContext, "history"> {
  readonly history: readonly StoredHistoryMessage[];
  readonly model: HarnessModelSnapshot;
  readonly requested: boolean;
  readonly overflow: boolean;
  readonly tokens: number;
  readonly fixedTokens: number;
  estimate(messages: readonly StoredHistoryMessage[]): number;
  call(request: CompactionCallRequest): Promise<CompactionCallResult>;
  readonly abortSignal: AbortSignal;
}

export type HarnessCompactionStrategy = (
  ctx: HarnessCompactContext,
  below: Below<readonly StoredHistoryMessage[] | undefined>,
) => Maybe<readonly StoredHistoryMessage[] | undefined>;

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
  readonly toolCalls: readonly { readonly tool: string; readonly input: unknown }[];
  readonly hasOutputSchema?: boolean;
  readonly deliveredFinalOutput?: boolean;
  readonly endedTurn?: boolean;
}

export type HarnessAction =
  | { readonly model: true | { readonly message?: string | ModelMessage } }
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

export interface HarnessNextContext extends HarnessContext {
  readonly reason: "input" | "model" | "call" | "tasks";
  readonly calls: readonly HarnessNextCall[];
  readonly lastStep: HarnessLastStep | undefined;
  readonly continuations: number;
  readonly workingTasks: readonly string[];
}

export type HarnessOn = {
  readonly [K in HookEventType]?: (
    event: HookEvent<K>,
    ctx: HarnessObserverContext,
  ) => void | Promise<void>;
};

export type Below<T> = () => Promise<T>;

type Maybe<T> = T | Promise<T>;

export interface HarnessCallRequest {
  readonly disabledProviderTools?: ReadonlySet<string>;
  readonly instructions?: readonly string[];
  readonly maxOutputTokens?: number | null;
  readonly messages?: readonly ModelMessage[];
  readonly model?: PublicAgentStaticModelDefinition;
  readonly reasoning?: AgentReasoningDefinition;
  readonly retryReason?: "empty-response";
}

export interface HarnessCallContext {
  readonly abortSignal?: AbortSignal;
  readonly attemptedMaxOutputTokens: () => number | undefined;
  readonly hasEmittedOutput: boolean;
  readonly model: HarnessModelSnapshot;
  readonly purpose: "turn" | "compaction";
  readonly request: HarnessCallRequest;
  readonly sessionId: string;
  readonly turnId: string;
  compact(options?: { readonly overflow?: boolean }): Promise<boolean>;
  rewriteHistory(fn: (messages: readonly ModelMessage[]) => readonly ModelMessage[]): void;
}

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
    | string
    | ((
        ctx: HarnessInstructionsContext,
        below: Below<readonly string[]>,
      ) => Maybe<readonly string[]>);
  readonly context?: (
    ctx: HarnessContext,
    below: Below<readonly ModelMessage[]>,
  ) => Maybe<readonly ModelMessage[]>;
  readonly compact?: HarnessCompactionStrategy;
  readonly request?: (ctx: HarnessContext, below: Below<HarnessRequest>) => Maybe<HarnessRequest>;
  readonly call?: <TResult>(
    ctx: HarnessCallContext,
    below: (override?: Partial<HarnessCallRequest>) => Promise<TResult>,
  ) => Promise<TResult>;
  readonly next?: (ctx: HarnessNextContext, below: Below<HarnessAction>) => Maybe<HarnessAction>;
  readonly on?: HarnessOn;
}

export interface Harness {
  readonly [HARNESS]: true;
  readonly activeStages: number;
  readonly layers: readonly HarnessDefinition[];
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

export function defineHarness(
  definition: HarnessDefinition | Harness | readonly (HarnessDefinition | Harness)[],
): Harness {
  let activeStages = 0;
  const layers = (Array.isArray(definition) ? definition : [definition]).flatMap(
    (entry: HarnessDefinition | Harness) => {
      if (isHarness(entry)) {
        activeStages |= entry.activeStages;
        return entry.layers;
      }
      const layer = check(entry);
      activeStages |= stagesOf(layer);
      for (const child of layer.use ?? []) activeStages |= child.activeStages;
      return [layer];
    },
  );
  const naked = layers.findIndex((layer) => layer.extends === false);
  if (naked !== -1 && naked !== layers.length - 1) {
    throw new Error(
      "A harness layer with `extends: false` has nothing below it, so it must be the last layer of its stack.",
    );
  }
  return { [HARNESS]: true, activeStages, layers };
}

export function isHarness(value: unknown): value is Harness {
  return typeof value === "object" && value !== null && HARNESS in value;
}

export function toCompactionContext(ctx: HarnessCompactContext): CompactionContext {
  const adapted: CompactionContext = {
    abortSignal: ctx.abortSignal,
    call: (request) => ctx.call(request),
    estimate: (messages) => ctx.estimate(messages),
    fixedTokens: ctx.fixedTokens,
    get history() {
      return ctx.history;
    },
    model: {
      ...(ctx.model.contextWindowTokens !== undefined && {
        contextWindowTokens: ctx.model.contextWindowTokens,
      }),
      ...(ctx.model.maxOutputTokens !== undefined && {
        maxOutputTokens: ctx.model.maxOutputTokens,
      }),
      modelId: ctx.model.id,
      provider: ctx.model.provider ?? "unknown",
    },
    overflow: ctx.overflow,
    requested: ctx.requested,
    session: { id: ctx.session.id },
    tokens: ctx.tokens,
  };
  return copyCompactionInternals(ctx, adapted);
}

export function adaptCompactionStrategy(strategy: CompactionStrategy): HarnessCompactionStrategy {
  return (ctx, below) => strategy(toCompactionContext(ctx), below);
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
      if (
        typeof tool !== "object" ||
        tool === null ||
        (tool as Record<symbol, unknown>)[TOOL_BRAND] !== true
      ) {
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
