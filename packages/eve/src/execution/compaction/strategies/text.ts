import type { ModelMessage } from "ai";

import { createLogger } from "#context/logging.js";
import { ContentFilteredModelResponseError } from "#execution/model-port/call/errors.js";
import type { PublicAgentStaticModelDefinition } from "#shared/agent-definition.js";
import { CompactionOverLimitError } from "#shared/compaction-over-limit-error.js";
import {
  type CompactionContext,
  DEFAULT_COMPACTION_THRESHOLD,
  estimateRatioOf,
  summaryRatioOf,
  isRecompacting,
} from "#shared/compaction-strategy.js";
import type { StoredHistoryMessage } from "#shared/history-message.js";

import {
  assertThreshold,
  belowThreshold,
  budgetAgainstWindow,
  budgetAt,
  type CompactionBudget,
  historyBudget,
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

function emptySummaryError(finishReason: string): Error {
  const stopped = `The compaction model returned an empty summary (finish reason: ${finishReason}).`;
  return new Error(
    finishReason === "length"
      ? `${stopped} It used its whole output token budget before writing any text, usually on reasoning. Use a compaction model that doesn't reason by default, or turn its reasoning off.`
      : stopped,
  );
}

function thresholdClearingTrigger(threshold: number): number {
  return Math.max(1, threshold - COMPACTION_PROMPT_OVERHEAD_TOKENS);
}

/** What `textCompaction()` can change. */
export interface TextCompactionOptions {
  /** The model that writes the summary, when it isn't the turn's model. */
  readonly model?: PublicAgentStaticModelDefinition;
  /** Added to eve's checkpoint prompt, such as what the summary must keep word for word. */
  readonly instructions?: string;
  /** The fraction of the context window at which it compacts. Defaults to 0.9. */
  readonly threshold?: number;
  /**
   * Where the summary goes. `"top"`, the default, puts it before the messages eve keeps. `"bottom"`
   * puts it after them, next to the turn the model answers.
   */
  readonly placement?: CheckpointPlacement;
}

/**
 * eve's text compaction, which writes a summary any model can read: it caps oversized tool results in older history, and
 * summarizes the older history if capping doesn't fit.
 *
 * ```ts
 * experimental: {
 *   compaction: textCompaction({
 *     model: "openai/gpt-5-mini",
 *     instructions: "Keep every ticket ID exactly as written.",
 *   }),
 * },
 * ```
 */
export function textCompaction(
  options: TextCompactionOptions = {},
): (ctx: CompactionContext) => Promise<readonly StoredHistoryMessage[] | undefined> {
  const fraction = options.threshold ?? DEFAULT_COMPACTION_THRESHOLD;
  assertThreshold(fraction);
  const placement = options.placement ?? "top";
  if (placement !== "top" && placement !== "bottom") {
    throw new Error(`"placement" must be "top" or "bottom", not ${JSON.stringify(placement)}.`);
  }

  const compactWithin = async (
    ctx: CompactionContext,
    budget: CompactionBudget,
    nextStepRoom: "optional" | "required",
  ): Promise<readonly StoredHistoryMessage[] | undefined> => {
    if (belowThreshold(ctx, budget.threshold, COMPACTION_PROMPT_OVERHEAD_TOKENS)) return undefined;
    const { history } = ctx;
    const ratio = estimateRatioOf(ctx);
    const own = (messages: readonly StoredHistoryMessage[]) => ctx.estimate(messages) / ratio;
    const fitted = historyBudget(budget, {
      estimateRatio: ratio,
      fixedTokens: ctx.fixedTokens / ratio,
      summaryRatio: summaryRatioOf(ctx),
    });
    const reactive = ctx.overflow && !ctx.requested;
    const forced = ctx.requested || ctx.overflow;
    const { messages } = await compactMessages(
      history as ModelMessage[],
      {
        estimate: (messages) => own(messages as StoredHistoryMessage[]),
        placement,
        lastStage:
          isRecompacting(ctx) && !ctx.requested ? stageOfPreviousResult(history) : undefined,
        ...(!forced && { nextStepRoom }),
        recentWindowSize: RECENT_WINDOW_SIZE,
        target: reactive
          ? Math.max(1, Math.min(fitted.target, Math.floor(ctx.tokens * 0.5)))
          : fitted.target,
        threshold: thresholdClearingTrigger(fitted.threshold),
      },
      async (prompt) => {
        const { finishReason, text } = await ctx.call({
          messages: prompt.messages as StoredHistoryMessage[],
          model: options.model,
          system:
            options.instructions === undefined
              ? prompt.system
              : `${prompt.system}\n\n${options.instructions}`,
        });
        if (finishReason === "content-filter") throw new ContentFilteredModelResponseError();
        if (text.trim().length === 0) throw emptySummaryError(finishReason);
        return text;
      },
      forced,
      !ctx.requested,
      reactive
        ? Math.max(
            1,
            Math.min(thresholdClearingTrigger(fitted.threshold), Math.floor(own(history) * 0.75)),
          )
        : undefined,
    );
    return messages as StoredHistoryMessage[];
  };

  return async (ctx) => {
    const window = ctx.model.contextWindowTokens;
    const own = budgetAt(window, fraction);
    const scope = { sessionId: ctx.session.id };
    try {
      return await compactWithin(
        ctx,
        own,
        window !== undefined && window > own.threshold ? "required" : "optional",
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
          return await compactWithin(ctx, budgetAgainstWindow(window), "optional");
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

function stageOfPreviousResult(
  history: readonly StoredHistoryMessage[],
): CompactionStage | undefined {
  const { conversation, previousCheckpoint } = extractPreviousCheckpoint(history as ModelMessage[]);
  if (previousCheckpoint === undefined) return undefined;
  return conversation.some((message) => message.role === "tool") ? "tail" : "text-tail";
}
