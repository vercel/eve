import type { ModelMessage } from "ai";

import type { NativeCompactionProfile } from "#execution/model-port/model-profile.js";
import { belowThreshold, thresholdTokens } from "#execution/compaction/strategies/budget.js";
import {
  type CompactionContext,
  estimateRatioOf,
  isRecompacting,
  nativeCompactionOf,
  summaryRatioOf,
  withCompactionInternals,
} from "#shared/compaction-strategy.js";

const RECORD_KIND = "openai.compaction";
const CONTINUATION: ModelMessage = { role: "user", content: "Continue." };

export function supportsOpenAICompaction(model: {
  readonly provider: string;
  readonly modelId: string;
}): boolean {
  const provider = model.provider.toLowerCase();
  return (
    provider === "openai" ||
    provider === "openai.responses" ||
    (provider.split(".")[0] === "gateway" && model.modelId.toLowerCase().startsWith("openai/"))
  );
}

function holdsRecord(message: ModelMessage): boolean {
  return (
    message.role === "assistant" &&
    Array.isArray(message.content) &&
    message.content.some((part) => part.type === "custom" && part.kind === RECORD_KIND)
  );
}

function lastRecordIndex(messages: readonly ModelMessage[]): number {
  return messages.findLastIndex(holdsRecord);
}

export function withoutOpenAICompaction<Message extends ModelMessage>(
  messages: readonly Message[],
): Message[] {
  if (lastRecordIndex(messages) === -1) return [...messages];
  return messages.flatMap((message) => {
    if (message.role !== "assistant" || !Array.isArray(message.content)) return [message];
    const kept = message.content.filter(
      (part) => !(part.type === "custom" && part.kind === RECORD_KIND),
    );
    if (kept.length === message.content.length) return [message];
    return kept.length === 0 ? [] : [{ ...message, content: kept }];
  });
}

export function openaiUnreadableWarning(
  messages: readonly ModelMessage[],
  model: { readonly provider: string; readonly modelId: string },
): string | undefined {
  if (lastRecordIndex(messages) === -1) return undefined;
  return `The history holds an OpenAI compaction record that ${model.provider} ${model.modelId} cannot read, so eve leaves it out of the request and the model loses what it held. Switch back to the OpenAI Responses API, or compact again with a text strategy.`;
}

const isTrigger: NativeCompactionProfile["isTrigger"] = (providerOptions) =>
  providerOptions?.openai?.compactionTrigger === true;

const compact: NativeCompactionProfile["compact"] = async (ctx, fraction) => {
  if (belowThreshold(ctx, thresholdTokens(ctx.model.contextWindowTokens, fraction))) {
    return undefined;
  }
  const recordAt = lastRecordIndex(ctx.history);
  if (
    recordAt !== -1 &&
    ctx.history.slice(recordAt + 1).every((message) => message.role === "user")
  ) {
    return undefined;
  }
  const lastNonUser = ctx.history.findLastIndex((message) => message.role !== "user");
  const firstTrailing = lastNonUser === -1 ? ctx.history.length : lastNonUser + 1;
  const { messages } = await ctx.call({
    messages: ctx.history.slice(0, firstTrailing),
    promptCache: "turn",
    providerOptions: { openai: { compactionTrigger: true } },
    tools: "turn",
  });
  const last = messages.at(-1);
  if (last === undefined || !holdsRecord(last)) {
    throw new Error(
      `${ctx.model.provider} ${ctx.model.modelId} answered the compaction request without a compaction record.`,
    );
  }
  return [...messages, ...ctx.history.slice(firstTrailing)];
};

const keepRecord: NativeCompactionProfile["keepRecord"] = (summarize) => async (ctx) => {
  const recordAt = lastRecordIndex(ctx.history);
  if (recordAt === -1) return summarize(ctx);
  const kept = ctx.history.slice(0, recordAt + 1);
  const rest = ctx.history.slice(recordAt + 1);
  if (rest.length === 0) return undefined;
  const keptTokens = ctx.estimate(kept);
  const nativeCompaction = nativeCompactionOf(ctx);
  const summarized = await summarize(
    withCompactionInternals(
      {
        ...ctx,
        fixedTokens: ctx.fixedTokens + keptTokens,
        history: rest,
        tokens: Math.max(0, ctx.tokens - keptTokens),
      } satisfies CompactionContext,
      {
        estimateRatio: estimateRatioOf(ctx),
        ...(nativeCompaction !== undefined && { nativeCompaction }),
        recompacting: isRecompacting(ctx),
        summaryRatio: summaryRatioOf(ctx),
      },
    ),
  );
  return summarized === undefined ? undefined : [...kept, ...summarized];
};

const prepare: NativeCompactionProfile["prepare"] = ({ gateway, messages, providerOptions }) => {
  const recordAt = lastRecordIndex(messages);
  if (recordAt === -1 && !isTrigger(providerOptions)) {
    return { messages: [...messages], providerOptions };
  }
  const configured = providerOptions?.gateway?.only;
  if (gateway && Array.isArray(configured) && !configured.includes("openai")) {
    throw new Error(
      `OpenAI compaction, a compaction request or a stored record, only works on OpenAI, and this agent's gateway.only (${configured.join(", ")}) excludes openai, so eve did not send the history.`,
    );
  }
  return {
    messages:
      recordAt === -1 || messages[recordAt + 1]?.role === "user"
        ? [...messages]
        : [...messages.slice(0, recordAt + 1), CONTINUATION, ...messages.slice(recordAt + 1)],
    providerOptions: gateway
      ? {
          ...providerOptions,
          gateway: { ...providerOptions?.gateway, only: ["openai"] },
        }
      : providerOptions,
  };
};

export const openaiNativeCompaction: NativeCompactionProfile = {
  compact,
  isTrigger,
  keepRecord,
  prepare,
};
