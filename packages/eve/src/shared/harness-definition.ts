import type { ModelMessage } from "ai";

import type { ContextAccessor } from "#context/key.js";
import type { SessionFrame } from "#dynamic/definition.js";
import type { RetryPolicy } from "#execution/model-port/call/retry.js";
import type { ResolvedStepInput } from "#harness/hitl/index.js";
import type { SessionView } from "#harness/session-machine/view.js";
import type { HarnessStepInput } from "#harness/types.js";
import type { HookEvent, HookEventType } from "#public/definitions/hook.js";
import type {
  AgentReasoningDefinition,
  PublicAgentDynamicModelResult,
} from "#shared/agent-definition.js";
import type { CompactionStrategy } from "#shared/compaction-strategy.js";
import type { JsonObject } from "#shared/json.js";
import type { MessageContent } from "#shared/message-content.js";
import type { DynamicToolEntry } from "#tools/dynamic.js";

const HARNESS: unique symbol = Symbol.for("eve:harness");

export interface HarnessTool {
  readonly name: string;
  readonly description: string;
  readonly deferred: boolean;
}

export type HarnessTools = Readonly<Record<string, HarnessTool | DynamicToolEntry>>;

export interface HarnessRequest {
  readonly instructions: readonly string[];
  readonly messages: readonly ModelMessage[];
  readonly tools: Readonly<Record<string, HarnessTool>>;
  readonly providerOptions?: Record<string, JsonObject>;
}

export interface HarnessContext extends SessionFrame {
  readonly input: string;
  readonly history: readonly ModelMessage[];
  readonly harness: {
    tools(): Promise<Readonly<Record<string, HarnessTool>>>;
    instructions(): Promise<readonly string[]>;
  };
}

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

export const HarnessNextRetry = Symbol("eve.harness.next.retry");

export type InternalHarnessNextContext = HarnessNextContext & {
  readonly [HarnessNextRetry]?: {
    readonly kind?: "length" | "missing_final_output";
    readonly missingFinalOutputRetries: number;
  };
};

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
    ctx: Omit<HarnessContext, "harness">,
  ) => void | Promise<void>;
};

export type Below<T> = () => Promise<T>;

type Maybe<T> = T | Promise<T>;

export interface HarnessCallRequest {
  readonly disabledProviderTools?: ReadonlySet<string>;
  readonly extraSystemNote?: string;
  readonly maxOutputTokens?: number | null;
  readonly messages?: readonly ModelMessage[];
  readonly reasoning?: AgentReasoningDefinition;
  readonly retryReason?: "empty-response";
  readonly strippedImages?: boolean;
  readonly trailingUserNote?: string;
}

export interface HarnessCallContext {
  readonly abortSignal?: AbortSignal;
  readonly attemptedMaxOutputTokens: () => number | undefined;
  readonly canCompactOverflow: () => boolean;
  readonly modelId: string;
  readonly purpose: "turn" | "compaction";
  readonly request: HarnessCallRequest;
  readonly sessionId: string;
  readonly turnId: string;
  requestOverflowCompaction(): void;
  rewriteHistory(fn: (messages: readonly ModelMessage[]) => readonly ModelMessage[]): void;
}

export interface InternalHarnessCallContext extends HarnessCallContext {
  readonly retryPolicies?: readonly RetryPolicy[];
  readonly store?: ContextAccessor;
}

export interface HarnessIntakeContext {
  readonly input: HarnessStepInput | undefined;
  readonly queued: HarnessStepInput | undefined;
  readonly hasOpenLimit: boolean;
  readonly takeQueued: boolean;
  readonly typedAnswersAllowed: boolean;
  readonly view: SessionView;
}

export interface HarnessIntakeResult {
  readonly displayMessage?: MessageContent;
  readonly ignoredDeliveryIds?: readonly string[];
  readonly input?: ResolvedStepInput;
  readonly rawInput?: HarnessStepInput;
  readonly typedMessage?: HarnessStepInput["message"];
}

export interface HarnessDefinition {
  readonly name?: string;
  readonly disable?: readonly string[];
  readonly use?: readonly Harness[];
  readonly extends?: false;
  readonly model?: (
    ctx: Omit<HarnessContext, "harness">,
    below: Below<PublicAgentDynamicModelResult | undefined>,
  ) => Maybe<PublicAgentDynamicModelResult | undefined>;
  readonly tools?:
    | Readonly<Record<string, DynamicToolEntry>>
    | ((
        ctx: HarnessContext,
        below: Below<Readonly<Record<string, HarnessTool>>>,
      ) => Maybe<HarnessTools>);
  readonly instructions?:
    | string
    | ((ctx: HarnessContext, below: Below<readonly string[]>) => Maybe<readonly string[]>);
  readonly context?: (
    ctx: HarnessContext,
    below: Below<readonly ModelMessage[]>,
  ) => Maybe<readonly ModelMessage[]>;
  readonly request?: (ctx: HarnessContext, below: Below<HarnessRequest>) => Maybe<HarnessRequest>;
  readonly compact?: CompactionStrategy;
  readonly next?: (ctx: HarnessNextContext, below: Below<HarnessAction>) => Maybe<HarnessAction>;
  readonly on?: HarnessOn;
}

export interface Harness {
  readonly [HARNESS]: true;
  readonly layers: readonly HarnessDefinition[];
}

export interface InternalHarnessDefinition extends HarnessDefinition {
  readonly call?: <TResult>(
    ctx: HarnessCallContext,
    below: (override?: Partial<HarnessCallRequest>) => Promise<TResult>,
  ) => Promise<TResult>;
  readonly intake?: (
    ctx: HarnessIntakeContext,
    below: (override?: Partial<HarnessIntakeContext>) => Promise<HarnessIntakeResult>,
  ) => Maybe<HarnessIntakeResult>;
}

type HarnessInput<T> = T | Harness | readonly (T | Harness)[];

const PUBLIC_STAGES = [
  "model",
  "tools",
  "instructions",
  "context",
  "request",
  "compact",
  "next",
  "on",
];
const STAGE_TYPES: Readonly<Record<string, readonly string[]>> = {
  instructions: ["function", "string"],
  on: ["object"],
  tools: ["function", "object"],
};
const INTERNAL_STAGES = [...PUBLIC_STAGES, "call", "intake"];
const internalLayers = new WeakSet<HarnessDefinition>();

export function defineHarness(
  definition: HarnessDefinition | Harness | readonly (HarnessDefinition | Harness)[],
): Harness {
  return compose(definition, false);
}

export function defineInternalHarness(
  definition: HarnessInput<InternalHarnessDefinition>,
): Harness {
  return compose(definition, true);
}

export function internalStagesOf(
  definition: HarnessDefinition,
): Pick<InternalHarnessDefinition, "call" | "intake"> {
  return internalLayers.has(definition) ? (definition as InternalHarnessDefinition) : {};
}

function compose(definition: HarnessInput<InternalHarnessDefinition>, internal: boolean): Harness {
  const layers = (Array.isArray(definition) ? definition : [definition]).flatMap(
    (entry: InternalHarnessDefinition | Harness) => {
      if (isHarness(entry)) return entry.layers;
      const layer = check(entry, internal ? INTERNAL_STAGES : PUBLIC_STAGES);
      if (internal) internalLayers.add(layer);
      return [layer];
    },
  );
  const naked = layers.findIndex((layer) => layer.extends === false);
  if (naked !== -1 && naked !== layers.length - 1) {
    throw new Error(
      "A harness layer with `extends: false` has nothing below it, so it must be the last layer of its stack.",
    );
  }
  return { [HARNESS]: true, layers };
}

export function isHarness(value: unknown): value is Harness {
  return typeof value === "object" && value !== null && HARNESS in value;
}

function check(
  definition: InternalHarnessDefinition,
  stages: readonly string[],
): HarnessDefinition {
  if (typeof definition !== "object" || definition === null) {
    throw new Error("defineHarness() takes a layer object, a harness, or an array of them.");
  }
  for (const [key, value] of Object.entries(definition)) {
    if (key === "name" || key === "disable" || key === "use" || key === "extends") continue;
    if (!stages.includes(key)) {
      throw new Error(
        `A harness layer has no "${key}" stage. Stages: ${stages.join(", ")}; layer options: name, disable, use, extends.`,
      );
    }
    const types = STAGE_TYPES[key] ?? ["function"];
    if (value !== undefined && (value === null || !types.includes(typeof value))) {
      throw new Error(
        `Harness layer "${key}" must be of type ${types.join(" or ")}; got ${value === null ? "null" : typeof value}.`,
      );
    }
  }
  if (definition.extends !== undefined && definition.extends !== false) {
    throw new Error(
      'Harness layer "extends" only accepts false, which drops eve\'s defaults below the layer. Omit it to keep them.',
    );
  }
  if (
    definition.name !== undefined &&
    (typeof definition.name !== "string" || definition.name.length === 0)
  ) {
    throw new Error('Harness layer "name" must be a non-empty string.');
  }
  if (definition.disable !== undefined) {
    if (
      !Array.isArray(definition.disable) ||
      definition.disable.some((item) => typeof item !== "string")
    ) {
      throw new Error('Harness layer "disable" must be an array of layer name strings.');
    }
  }
  if (definition.use !== undefined) {
    if (!Array.isArray(definition.use) || definition.use.some((item) => !isHarness(item))) {
      throw new Error('Harness layer "use" must be an array of defineHarness() values.');
    }
  }
  return Object.freeze({ ...definition });
}
