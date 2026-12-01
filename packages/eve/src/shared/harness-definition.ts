import type { ModelMessage } from "ai";

import type { SessionFrame } from "#dynamic/definition.js";
import type { HookEvent, HookEventType } from "#public/definitions/hook.js";
import type { CompactionStrategy } from "#shared/compaction-strategy.js";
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

/** What every stage reads: the session as of its latest commit, and the rest of the stack. */
export interface HarnessContext extends SessionFrame {
  /** The text of the open turn's input, or `""` between turns. */
  readonly input: string;
  /** The conversation as recorded, as of the latest commit. */
  readonly history: readonly ModelMessage[];
  /**
   * The other stages. In `request`, they reflect the whole stack. In `tools`, `instructions`,
   * `context`, and `model`, they reflect the layers below this one.
   */
  readonly harness: {
    tools(): Promise<Readonly<Record<string, HarnessTool>>>;
    instructions(): Promise<readonly string[]>;
  };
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
   * Decides whether to rewrite stored conversation history before a model call or on
   * `session.compact()`. Call `below()` to delegate to lower layers or eve's built-in compaction.
   */
  readonly compact?: CompactionStrategy;
  /** Post-commit event handlers. Every layer's handlers run; they do not wrap each other. */
  readonly on?: HarnessOn;
}

/** A harness: an ordered stack of layers, outermost first. */
export interface Harness {
  readonly [HARNESS]: true;
  readonly layers: readonly HarnessDefinition[];
}

const STAGES = new Set(["extends", "tools", "instructions", "context", "compact", "on"]);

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
        `A harness layer has no "${key}" stage. Stages: tools, instructions, context, compact, on.`,
      );
    }
  }
  return Object.freeze({ ...definition });
}
