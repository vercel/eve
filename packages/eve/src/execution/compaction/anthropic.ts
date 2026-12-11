import type { ModelMessage } from "ai";

import type { NativeCompactionProfile } from "#execution/model-port/model-profile.js";
import { belowThreshold, thresholdTokens } from "#execution/compaction/strategies/budget.js";
import { keepNativeRecord } from "#execution/compaction/native-record.js";
import { isObject } from "#shared/guards.js";

const CONTINUATION: ModelMessage = { role: "user", content: "Continue." };

const COMPACTING_MODEL =
  /claude-(?:(?:opus|sonnet|haiku)-5(?:[.-]|$)|fable-|(?:opus-4-[678]|sonnet-4-6)(?:[.-]|$))/;

export function supportsAnthropicCompaction(model: {
  readonly provider: string;
  readonly modelId: string;
}): boolean {
  const provider = model.provider.toLowerCase();
  const modelId = model.modelId.toLowerCase();
  const anthropic =
    provider.split(".")[0] === "gateway"
      ? modelId.startsWith("anthropic/")
      : provider.includes("anthropic") ||
        (provider.includes("bedrock") && modelId.includes("anthropic"));
  return anthropic && COMPACTING_MODEL.test(modelId);
}

function compactionOf(message: ModelMessage): { readonly signed: boolean } | undefined {
  if (message.role !== "assistant" || !Array.isArray(message.content)) return undefined;
  for (const part of message.content) {
    if (part.type !== "text" || !isObject(part.providerOptions)) continue;
    const anthropic = part.providerOptions.anthropic;
    if (!isObject(anthropic) || anthropic.type !== "compaction") continue;
    return { signed: typeof anthropic.signature === "string" };
  }
  return undefined;
}

function holdsCompaction(message: ModelMessage | undefined): boolean {
  return message !== undefined && compactionOf(message) !== undefined;
}

function lastCompactionIndex(messages: readonly ModelMessage[]): number {
  return messages.findLastIndex(holdsCompaction);
}

export function withoutAnthropicCompaction<Message extends ModelMessage>(
  messages: readonly Message[],
): Message[] {
  return messages.flatMap((message) => {
    if (message.role !== "assistant" || !Array.isArray(message.content)) return [message];
    const kept = message.content.filter((part) => {
      if (part.type !== "text" || !isObject(part.providerOptions)) return true;
      const anthropic = part.providerOptions.anthropic;
      return !isObject(anthropic) || anthropic.type !== "compaction";
    });
    if (kept.length === message.content.length) return [message];
    return kept.length === 0 ? [] : [{ ...message, content: kept }];
  });
}

export function anthropicUnreadableWarning(
  messages: readonly ModelMessage[],
  model: { readonly provider: string; readonly modelId: string },
): string | undefined {
  if (lastCompactionIndex(messages) === -1) return undefined;
  return `The history holds an Anthropic compaction block that ${model.provider} ${model.modelId} cannot read, so eve leaves it out of the request and the model loses what it held. Switch back to Anthropic, or compact again with a text strategy.`;
}

const isTrigger: NativeCompactionProfile["isTrigger"] = (providerOptions) =>
  providerOptions?.anthropic?.compaction !== undefined;

const compact: NativeCompactionProfile["compact"] = async (ctx, fraction) => {
  if (belowThreshold(ctx, thresholdTokens(ctx.model.contextWindowTokens, fraction))) {
    return undefined;
  }
  const compactionAt = lastCompactionIndex(ctx.history);
  if (
    compactionAt !== -1 &&
    ctx.history.slice(compactionAt + 1).every((message) => message.role === "user")
  ) {
    return undefined;
  }
  const lastNonUser = ctx.history.findLastIndex((message) => message.role !== "user");
  const firstTrailing = lastNonUser === -1 ? ctx.history.length : lastNonUser + 1;
  const { messages, rawFinishReason } = await ctx.call({
    messages: ctx.history.slice(0, firstTrailing),
    promptCache: "turn",
    providerOptions: { anthropic: { compaction: { type: "summarize" } } },
    tools: "turn",
  });
  const last = messages.at(-1);
  if (last === undefined || !holdsCompaction(last)) {
    throw new Error(
      `${ctx.model.provider} ${ctx.model.modelId} answered the compaction request without a compaction block (raw finish reason: ${rawFinishReason ?? "none"}).`,
    );
  }
  if (!compactionOf(last)?.signed) {
    throw new Error(
      `${ctx.model.provider} ${ctx.model.modelId} answered the compaction request with an unsigned compaction block, which cannot be replayed.`,
    );
  }
  return [...messages, ...ctx.history.slice(firstTrailing)];
};

const keepRecord = keepNativeRecord(lastCompactionIndex);

const prepare: NativeCompactionProfile["prepare"] = ({ gateway, messages, providerOptions }) => {
  const compactionAt = lastCompactionIndex(messages);
  if (compactionAt === -1 && !isTrigger(providerOptions)) {
    return { messages: [...messages], providerOptions };
  }
  const configured = providerOptions?.gateway?.only;
  if (gateway && Array.isArray(configured) && !configured.includes("anthropic")) {
    throw new Error(
      `Anthropic compaction, a compaction request or a stored compaction block, only works on Anthropic, and this agent's gateway.only (${configured.join(", ")}) excludes anthropic, so eve did not send the history.`,
    );
  }
  return {
    messages:
      compactionAt === -1 || messages[compactionAt + 1]?.role === "user"
        ? [...messages]
        : [
            ...messages.slice(0, compactionAt + 1),
            CONTINUATION,
            ...messages.slice(compactionAt + 1),
          ],
    providerOptions: gateway
      ? {
          ...providerOptions,
          gateway: { ...providerOptions?.gateway, only: ["anthropic"] },
        }
      : providerOptions,
  };
};

export const anthropicNativeCompaction: NativeCompactionProfile = {
  compact,
  isTrigger,
  keepRecord,
  prepare,
};
