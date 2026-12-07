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

/** A tool offered to a model call, as a harness reads and filters it. */
export interface HarnessTool {
  readonly name: string;
  readonly description: string;
  /** Reached through `eve__search` and `eve__tool` instead of the model's direct tool list. */
  readonly deferred: boolean;
}

/**
 * The tools a `tools` stage returns, keyed by tool name. Existing tools from `below()` are
 * {@link HarnessTool} entries (whose `description` and `deferred` may be updated); new tools are
 * `defineTool()` definitions.
 */
export type HarnessTools = Readonly<Record<string, HarnessTool | DynamicToolEntry>>;

/** One model call, as `request` reads and returns it. */
export interface HarnessRequest {
  /** System prompt parts, in the order the model reads them. */
  readonly instructions: readonly string[];
  /** Messages laid out for this call: history, each turn's anchored context, and announcements. */
  readonly messages: readonly ModelMessage[];
  /** Tools offered to this call. Return a subset to narrow this one call. */
  readonly tools: Readonly<Record<string, HarnessTool>>;
  /** Optional provider options merged onto this one model call. */
  readonly providerOptions?: Record<string, JsonObject>;
}

/** What every stage reads: the session as of its latest commit, and the rest of the stack. */
export interface HarnessContext extends SessionFrame {
  /** The text of the open turn's input, or `""` between turns. */
  readonly input: string;
  /** The conversation as recorded, as of the latest commit. */
  readonly history: readonly ModelMessage[];
  /**
   * The other stages. In `request`, they reflect the whole stack. In `tools`, `instructions`, and
   * `context`, they reflect the layers below this one.
   */
  readonly harness: {
    tools(): Promise<Readonly<Record<string, HarnessTool>>>;
    instructions(): Promise<readonly string[]>;
  };
}

/** One settled tool call from the current turn, visible to `next`. */
export interface HarnessNextCall {
  readonly callId: string;
  readonly tool: string;
  readonly input: unknown;
  readonly output?: unknown;
  readonly error?: string;
  readonly status: "completed" | "failed" | "denied" | "cancelled";
  /** Tag passed when a harness layer issued this call via `{ call: [{ tool, input, tag }] }`. */
  readonly tag?: string;
}

/** Summary of the most recent model step in the current turn, if one has run. */
export interface HarnessLastStep {
  readonly text: string;
  readonly finishReason: string;
  readonly toolCalls: readonly { readonly tool: string; readonly input: unknown }[];
}

/** What `next` decides the turn should do next. */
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

/** Context passed to `next`. */
export interface HarnessNextContext extends HarnessContext {
  /** Why `next` is being asked right now. */
  readonly reason: "input" | "model" | "call" | "tasks";
  /** Settled tool calls from the current turn (both model-initiated and harness-initiated). */
  readonly calls: readonly HarnessNextCall[];
  /** Most recent model step in this turn, if any. */
  readonly lastStep: HarnessLastStep | undefined;
  /** Number of times this layer has redirected a settling turn back to `{ model }` or `{ call }` in this turn. */
  readonly continuations: number;
  /** IDs of background tasks still running in this session. */
  readonly workingTasks: readonly string[];
}

/** Handlers for session events, keyed by event type, run after the event is written. */
export type HarnessOn = {
  readonly [K in HookEventType]?: (
    event: HookEvent<K>,
    ctx: Omit<HarnessContext, "harness">,
  ) => void | Promise<void>;
};

/** The same stage from the layers under this one, computed on first call. */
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

/** One layer of a harness. Every stage is optional; an omitted stage delegates to the layers below. */
export interface HarnessDefinition {
  /** Optional layer identifier for in-place override or `disable`. */
  readonly name?: string;
  /** Layer names below this layer to drop; unknown names fail fast during stack composition. */
  readonly disable?: readonly string[];
  /** Child harnesses composed underneath this layer. */
  readonly use?: readonly Harness[];
  /** `false`: nothing is below this layer, neither eve's own defaults nor any extension harness. */
  readonly extends?: false;
  /** The model a call runs: a gateway ID, `DefinedModel`, or `ModelSelection`. */
  readonly model?: (
    ctx: Omit<HarnessContext, "harness">,
    below: Below<PublicAgentDynamicModelResult | undefined>,
  ) => Maybe<PublicAgentDynamicModelResult | undefined>;
  /** Tools to add, or a function that filters, updates, reorders, and adds tools. */
  readonly tools?:
    | Readonly<Record<string, DynamicToolEntry>>
    | ((
        ctx: HarnessContext,
        below: Below<Readonly<Record<string, HarnessTool>>>,
      ) => Maybe<HarnessTools>);
  /** An instruction to add, or a function over the system prompt's parts. */
  readonly instructions?:
    | string
    | ((ctx: HarnessContext, below: Below<readonly string[]>) => Maybe<readonly string[]>);
  /**
   * Per-turn context: messages placed right before that turn's input on every call, computed once
   * when the turn starts and kept with it for prompt caching.
   */
  readonly context?: (
    ctx: HarnessContext,
    below: Below<readonly ModelMessage[]>,
  ) => Maybe<readonly ModelMessage[]>;
  /**
   * The last change to a model call before it is sent. Used for this one call only; never mutates
   * recorded history.
   */
  readonly request?: (ctx: HarnessContext, below: Below<HarnessRequest>) => Maybe<HarnessRequest>;
  /**
   * Decides whether to rewrite stored conversation history before a model call or on
   * `session.compact()`. Call `below()` to delegate to lower layers or eve's built-in compaction.
   */
  readonly compact?: CompactionStrategy;
  /**
   * Controls what the turn does next: call the model, invoke tools directly (through eve's
   * catalog and approval checks), settle with a reply, fail, or wait for background tasks.
   */
  readonly next?: (ctx: HarnessNextContext, below: Below<HarnessAction>) => Maybe<HarnessAction>;
  /** Observer-only post-commit event handlers. Every layer runs independently; errors are logged and do not fail the turn. */
  readonly on?: HarnessOn;
}

/** A harness: an ordered stack of layers, outermost first. */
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

/**
 * Defines a harness: one layer, or a stack of layers (outermost first, nested harnesses flattened
 * in place). Attach it via `defineAgent({ experimental: { harness: defineHarness(...) } })`.
 */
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
