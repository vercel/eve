import type { ModelMessage } from "ai";

import { createLogger } from "#context/logging.js";
import { ContentFilteredModelResponseError } from "#execution/model-port/call/errors.js";
import { fromAiSdkMessages, toAiSdkMessages } from "#execution/model-port/message-codec.js";
import type {
  AgentReasoningDefinition,
  PublicAgentStaticModelDefinition,
} from "#shared/agent-definition.js";
import type { JsonObject } from "#shared/json.js";
import { CompactionOverLimitError } from "#shared/compaction-over-limit-error.js";
import { DEFAULT_COMPACTION_THRESHOLD } from "#shared/compaction.js";
import type { EveModelMessage } from "#shared/eve-message.js";
import {
  defineHarness,
  type Harness,
  type HarnessCompactContext,
  type HarnessCompactionStrategy,
} from "#shared/harness-definition.js";

import {
  assertThreshold,
  belowThreshold,
  budgetAgainstWindow,
  budgetAt,
  type CompactionBudget,
  historyBudget,
  thresholdTokens,
} from "./budget.js";
import { COMPACTION_PROMPT_OVERHEAD_TOKENS } from "./checkpoint-prompt.js";
import {
  type CheckpointPlacement,
  type CompactionStage,
  compactMessages,
  extractPreviousCheckpoint,
} from "./default-engine.js";

const log = /*#__PURE__*/ createLogger("harness.compaction");

const RECENT_WINDOW_SIZE = 10;

function assertPositiveInteger(name: string, value: number): void {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1) {
    throw new Error(`"${name}" must be a positive finite integer, not ${String(value)}.`);
  }
}

function emptySummaryError(finishReason: string): Error {
  const stopped = `The compaction model returned an empty summary (finish reason: ${finishReason}).`;
  return new Error(
    finishReason === "length"
      ? `${stopped} It used its whole output token budget before writing any text, usually on reasoning. Use a compaction model that doesn't reason by default, or turn its reasoning off.`
      : stopped,
  );
}

function incompleteSummaryError(finishReason: string): Error {
  const stopped = `The compaction model returned an incomplete summary (finish reason: ${finishReason}).`;
  return new Error(
    finishReason === "length"
      ? `${stopped} It reached its output token limit before finishing the summary. Raise \`maxOutputTokens\` or use a compaction model with a larger output limit.`
      : stopped,
  );
}

function thresholdClearingTrigger(threshold: number): number {
  return Math.max(1, threshold - COMPACTION_PROMPT_OVERHEAD_TOKENS);
}

/** Options for {@link textCompaction}. */
export interface TextCompactionOptions {
  readonly model?: PublicAgentStaticModelDefinition;
  readonly instructions?: string;
  readonly threshold?: number;
  /**
   * Absolute token ceiling for triggering compaction; combines with `threshold` as
   * `min(thresholdTokens, floor(window * threshold))`, recomputed per model selection.
   */
  readonly thresholdTokens?: number;
  /**
   * Token budget for the verbatim recent tail kept after the checkpoint, built backward in whole
   * exchanges without splitting tool calls from their results. When set, lifts the 10-message tail
   * cap and clamps safely to leave room for the summary.
   */
  readonly keepRecentTokens?: number;
  readonly placement?: CheckpointPlacement;
  /** Provider-specific options forwarded to the compaction summary model call. */
  readonly providerOptions?: Readonly<Record<string, JsonObject>>;
  /** Reasoning configuration forwarded to the compaction summary model call. */
  readonly reasoning?: AgentReasoningDefinition;
  /** Maximum output tokens for the compaction summary model call. */
  readonly maxOutputTokens?: number | null;
}

export function textCompactionStrategy(
  options: TextCompactionOptions = {},
): HarnessCompactionStrategy {
  if (options.threshold !== undefined) assertThreshold(options.threshold);
  if (options.thresholdTokens !== undefined) {
    assertPositiveInteger("thresholdTokens", options.thresholdTokens);
  }
  if (options.keepRecentTokens !== undefined) {
    assertPositiveInteger("keepRecentTokens", options.keepRecentTokens);
  }
  const placement = options.placement ?? "top";
  if (placement !== "top" && placement !== "bottom") {
    throw new Error(`"placement" must be "top" or "bottom", not ${JSON.stringify(placement)}.`);
  }

  const compactWithin = async (
    ctx: HarnessCompactContext,
    budget: CompactionBudget,
    nextStepRoom: "optional" | "required",
    summaryWindowTokens: number,
  ): Promise<readonly EveModelMessage[] | undefined> => {
    if (belowThreshold(ctx, budget.threshold, COMPACTION_PROMPT_OVERHEAD_TOKENS)) return undefined;
    const history = toAiSdkMessages(await ctx.getHistory());
    const ratio = ctx.tuning?.estimateRatio ?? 1;
    const summaryRatio = ctx.tuning?.summaryRatio ?? ratio;
    const own = (messages: readonly ModelMessage[]) =>
      ctx.estimate(fromAiSdkMessages(messages)) / ratio;
    const fitted = historyBudget(budget, {
      estimateRatio: ratio,
      fixedTokens: ctx.fixedTokens / ratio,
      summaryRatio,
    });
    const reactive = ctx.overflow && !ctx.requested;
    const forced = ctx.requested || ctx.overflow;
    const effectiveThreshold = thresholdClearingTrigger(fitted.threshold);
    const effectiveTarget =
      effectiveThreshold > 1 ? Math.max(1, Math.min(fitted.target, effectiveThreshold - 1)) : 1;
    const summaryBudget = Math.max(1, Math.floor(summaryWindowTokens / ratio));
    const { messages } = await compactMessages(
      history,
      {
        estimate: (messages) => own(messages),
        ...(options.keepRecentTokens !== undefined && {
          keepRecentTokens: Math.max(1, Math.floor(options.keepRecentTokens / ratio)),
        }),
        placement,
        lastStage:
          ctx.tuning?.recompacting === true && !ctx.requested
            ? stageOfPreviousResult(history)
            : undefined,
        ...(!forced && { nextStepRoom }),
        recentWindowSize:
          options.keepRecentTokens !== undefined ? Number.POSITIVE_INFINITY : RECENT_WINDOW_SIZE,
        target: reactive
          ? Math.max(1, Math.min(effectiveTarget, Math.floor(ctx.tokens * 0.5)))
          : effectiveTarget,
        threshold: effectiveThreshold,
      },
      async (prompt) => {
        const { finishReason, text } = await ctx.call({
          instructions:
            options.instructions === undefined
              ? prompt.system
              : `${prompt.system}\n\n${options.instructions}`,
          messages: fromAiSdkMessages(prompt.messages),
          ...(options.maxOutputTokens !== undefined && {
            maxOutputTokens: options.maxOutputTokens,
          }),
          ...(options.model !== undefined && { model: options.model }),
          ...(options.providerOptions !== undefined && {
            providerOptions: options.providerOptions,
          }),
          ...(options.reasoning !== undefined && { reasoning: options.reasoning }),
        });
        if (finishReason === "content-filter") throw new ContentFilteredModelResponseError();
        if (text.trim().length === 0) throw emptySummaryError(finishReason);
        if (finishReason !== "stop" && finishReason !== "other") {
          throw incompleteSummaryError(finishReason);
        }
        return text;
      },
      ctx.overflow,
      !ctx.requested,
      reactive
        ? Math.max(
            1,
            Math.min(
              summaryBudget,
              Math.floor(own(history) * 0.75) + COMPACTION_PROMPT_OVERHEAD_TOKENS,
            ),
          )
        : summaryBudget,
    );
    return fromAiSdkMessages(messages);
  };

  return async (ctx) => {
    const fraction = options.threshold ?? ctx.threshold ?? DEFAULT_COMPACTION_THRESHOLD;
    assertThreshold(fraction);
    const window = ctx.model.contextWindowTokens;
    const own = budgetAt(window, fraction, options.thresholdTokens);
    const summaryWindowTokens =
      options.model === undefined
        ? Math.max(own.threshold, thresholdTokens(window, fraction))
        : own.threshold;
    const scope = { sessionId: ctx.session.id };
    try {
      return await compactWithin(
        ctx,
        own,
        window !== undefined && window > own.threshold ? "required" : "optional",
        summaryWindowTokens,
      );
    } catch (error) {
      if (!(error instanceof CompactionOverLimitError)) throw error;
      if (ctx.requested) throw error;
      if (window === undefined) {
        log.warn(
          `${error.message} eve doesn't know this model's context window, so it sends the request as it is. Set \`modelContextWindowTokens\` in \`agent.ts\` to compact against it.`,
          scope,
        );
        return undefined;
      }
      if (window > own.threshold) {
        log.warn(
          `${error.message} eve compacts against the model's ~${window}-token context window instead.`,
          scope,
        );
        try {
          return await compactWithin(ctx, budgetAgainstWindow(window), "optional", window);
        } catch (overWindow) {
          if (!(overWindow instanceof CompactionOverLimitError)) throw overWindow;
        }
      }
      throw new CompactionOverLimitError(
        `The agent's system prompt, tools, memory and context leave no room for the conversation in this model's ~${window}-token context window. Shorten the instructions, remove tools or trim memory.`,
      );
    }
  };
}

/** Creates a harness that summarizes older conversation turns into a text checkpoint. */
export function textCompaction(options: TextCompactionOptions = {}): Harness {
  return defineHarness({ compact: textCompactionStrategy(options) });
}

function stageOfPreviousResult(history: readonly ModelMessage[]): CompactionStage | undefined {
  const { conversation, previousCheckpoint } = extractPreviousCheckpoint(history);
  if (previousCheckpoint === undefined) return undefined;
  return conversation.some((message) => message.role === "tool") ? "tail" : "text-tail";
}
