import type { ModelMessage } from "ai";

import type { NativeCompactionProfile } from "#execution/model-port/model-profile.js";
import { toAiSdkMessages } from "#execution/model-port/message-codec.js";
import { belowThreshold, thresholdTokens } from "#execution/compaction/strategies/budget.js";
import type { HarnessCompactContext } from "#shared/harness-definition.js";
import type { JsonObject } from "#shared/json.js";

const CONTINUATION: ModelMessage = { role: "user", content: "Continue." };

export function stripAssistantParts<Message extends ModelMessage>(
  messages: readonly Message[],
  isRemoved: (part: Exclude<ModelMessage["content"], string>[number]) => boolean,
): Message[] {
  return messages.flatMap((message) => {
    if (message.role !== "assistant" || !Array.isArray(message.content)) return [message];
    const kept = message.content.filter((part) => !isRemoved(part));
    if (kept.length === message.content.length) return [message];
    return kept.length === 0 ? [] : [{ ...message, content: kept }];
  });
}

function leadingSystemCount(messages: readonly ModelMessage[]): number {
  let head = 0;
  while (head < messages.length && messages[head]!.role === "system") head += 1;
  return head;
}

function recordFirst<Message>(messages: readonly Message[], head: number, at: number): Message[] {
  if (at <= head) return [...messages];
  return [
    ...messages.slice(0, head),
    messages[at]!,
    ...messages.slice(head, at),
    ...messages.slice(at + 1),
  ];
}

function keepNativeRecord(
  recordAt: (messages: readonly ModelMessage[]) => number,
): NativeCompactionProfile["keepRecord"] {
  return (summarize) => async (ctx) => {
    const history = await ctx.getHistory();
    const at = recordAt(toAiSdkMessages(history));
    if (at === -1) return await summarize(ctx);
    const kept = history.slice(0, at + 1);
    const rest = history.slice(at + 1);
    if (rest.length === 0) return undefined;
    const keptTokens = ctx.estimate(kept);
    const summarized = await summarize({
      ...ctx,
      fixedTokens: ctx.fixedTokens + keptTokens,
      getHistory: async () => rest,
      tokens: Math.max(0, ctx.tokens - keptTokens),
    });
    return summarized === undefined ? undefined : [...kept, ...summarized];
  };
}

export function createNativeCompactionProfile(spec: {
  readonly assertReply: (
    ctx: HarnessCompactContext,
    result: { readonly finishReason: string; readonly messages: readonly ModelMessage[] },
  ) => void;
  readonly gatewayOnlyError: (configured: readonly unknown[]) => string;
  readonly gatewayVendor: string;
  readonly isStandaloneRecord: (message: ModelMessage) => boolean;
  readonly isTrigger: NativeCompactionProfile["isTrigger"];
  readonly recordAt: (messages: readonly ModelMessage[]) => number;
  readonly triggerOptions: () => Readonly<Record<string, JsonObject>>;
}): NativeCompactionProfile {
  return {
    compact: async (ctx, fraction) => {
      if (belowThreshold(ctx, thresholdTokens(ctx.model.contextWindowTokens, fraction))) {
        return undefined;
      }
      const history = await ctx.getHistory();
      const at = spec.recordAt(toAiSdkMessages(history));
      if (at !== -1 && history.slice(at + 1).every((message) => message.role === "user")) {
        return undefined;
      }
      const lastNonUser = history.findLastIndex((message) => message.role !== "user");
      const firstTrailing = lastNonUser === -1 ? history.length : lastNonUser + 1;
      const result = await ctx.call({
        messages: history.slice(0, firstTrailing),
        promptCache: "turn",
        providerOptions: spec.triggerOptions(),
        tools: "turn",
      });
      spec.assertReply(ctx, {
        finishReason: result.finishReason,
        messages: toAiSdkMessages(result.messages),
      });
      return [...result.messages, ...history.slice(firstTrailing)];
    },
    isTrigger: spec.isTrigger,
    keepRecord: keepNativeRecord(spec.recordAt),
    prepare: ({ gateway, messages, providerOptions }) => {
      const at = spec.recordAt(messages);
      if (at === -1 && !spec.isTrigger(providerOptions)) {
        return { messages: [...messages], providerOptions };
      }
      const configured = providerOptions?.gateway?.only;
      if (gateway && Array.isArray(configured) && !configured.includes(spec.gatewayVendor)) {
        throw new Error(spec.gatewayOnlyError(configured));
      }
      const head = leadingSystemCount(messages);
      const canRelocate =
        at >= head &&
        spec.isStandaloneRecord(messages[at]!) &&
        messages.slice(head, at).every((message) => message.role === "user");
      const prepared = !canRelocate
        ? [...messages]
        : recordFirst(
            messages[at + 1]?.role === "user"
              ? messages
              : [...messages.slice(0, at + 1), CONTINUATION, ...messages.slice(at + 1)],
            head,
            at,
          );
      return {
        messages: prepared,
        providerOptions: gateway
          ? {
              ...providerOptions,
              gateway: { ...providerOptions?.gateway, only: [spec.gatewayVendor] },
            }
          : providerOptions,
      };
    },
  };
}
