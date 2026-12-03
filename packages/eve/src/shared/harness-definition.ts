import type { ModelMessage } from "ai";

import type { SessionFrame } from "#dynamic/definition.js";
import type { HookEvent, HookEventType } from "#public/definitions/hook.js";
import type { PublicAgentDynamicModelResult } from "#shared/agent-definition.js";
import type { CompactionStrategy } from "#shared/compaction-strategy.js";
import type { JsonObject } from "#shared/json.js";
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

/** One layer of a harness. Every stage is optional; an omitted stage delegates to the layers below. */
export interface HarnessDefinition {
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
  /** Post-commit event handlers. Every layer's handlers run; they do not wrap each other. */
  readonly on?: HarnessOn;
}

/** A harness: an ordered stack of layers, outermost first. */
export interface Harness {
  readonly [HARNESS]: true;
  readonly layers: readonly HarnessDefinition[];
}

const STAGES = new Set([
  "extends",
  "model",
  "tools",
  "instructions",
  "context",
  "request",
  "compact",
  "next",
  "on",
]);

/**
 * Defines a harness: one layer, or a stack of layers (outermost first, nested harnesses flattened
 * in place). Attach it via `defineAgent({ experimental: { harness: defineHarness(...) } })`.
 */
export function defineHarness(
  definition: HarnessDefinition | Harness | readonly (HarnessDefinition | Harness)[],
): Harness {
  const layers = (Array.isArray(definition) ? definition : [definition]).flatMap(
    (entry: HarnessDefinition | Harness) => (isHarness(entry) ? entry.layers : [check(entry)]),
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

function check(definition: HarnessDefinition): HarnessDefinition {
  if (typeof definition !== "object" || definition === null) {
    throw new Error("defineHarness() takes a layer object, a harness, or an array of them.");
  }
  for (const key of Object.keys(definition)) {
    if (!STAGES.has(key)) {
      throw new Error(
        `A harness layer has no "${key}" stage. Stages: model, tools, instructions, context, request, compact, next, on.`,
      );
    }
  }
  return Object.freeze({ ...definition });
}
