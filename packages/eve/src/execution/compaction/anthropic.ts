import type { ModelMessage } from "ai";

import type { NativeCompactionProfile } from "#execution/model-port/model-profile.js";
import {
  createNativeCompactionProfile,
  stripAssistantParts,
} from "#execution/compaction/native-record.js";
import { isObject } from "#shared/guards.js";

const COMPACTING_MODEL =
  /claude-(?:(?:opus|sonnet|haiku)-5(?:[.-]|$)|fable-|(?:opus-4[.-][678]|sonnet-4[.-]6)(?:[.-]|$))/;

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

function compactionPartOf(
  part: Exclude<ModelMessage["content"], string>[number],
): { readonly signed: boolean } | undefined {
  if (part.type !== "text" || !isObject(part.providerOptions)) return undefined;
  const anthropic = part.providerOptions.anthropic;
  if (!isObject(anthropic) || anthropic.type !== "compaction") return undefined;
  return { signed: typeof anthropic.signature === "string" };
}

function compactionOf(message: ModelMessage): { readonly signed: boolean } | undefined {
  if (message.role !== "assistant" || !Array.isArray(message.content)) return undefined;
  for (const part of message.content) {
    const found = compactionPartOf(part);
    if (found !== undefined) return found;
  }
  return undefined;
}

export function holdsAnthropicCompaction(message: ModelMessage | undefined): boolean {
  return message !== undefined && compactionOf(message) !== undefined;
}

function isAnthropicMessageMetadataPart(
  part: Exclude<ModelMessage["content"], string>[number],
): boolean {
  return part.type === "custom" && part.kind === "anthropic.message_start";
}

function isStandaloneAnthropicCompaction(message: ModelMessage): boolean {
  if (message.role !== "assistant" || !Array.isArray(message.content)) return false;
  let hasSigned = false;
  for (const part of message.content) {
    if (isAnthropicMessageMetadataPart(part)) continue;
    if (compactionPartOf(part)?.signed !== true) return false;
    hasSigned = true;
  }
  return hasSigned;
}

function lastCompactionIndex(messages: readonly ModelMessage[]): number {
  return messages.findLastIndex(holdsAnthropicCompaction);
}

export function withoutAnthropicCompaction<Message extends ModelMessage>(
  messages: readonly Message[],
): Message[] {
  return stripAssistantParts(messages, (part) => compactionPartOf(part) !== undefined);
}

export function anthropicUnreadableWarning(
  messages: readonly ModelMessage[],
  model: { readonly provider: string; readonly modelId: string },
): string | undefined {
  if (lastCompactionIndex(messages) === -1) return undefined;
  return `The history holds an Anthropic compaction block that ${model.provider} ${model.modelId} cannot read, so eve leaves it out of the request and the model loses what it held. Switch back to Anthropic, or compact again with a text strategy.`;
}

export const anthropicNativeCompaction: NativeCompactionProfile = createNativeCompactionProfile({
  assertReply: (ctx, { finishReason, messages }) => {
    const last = messages.at(-1);
    const block = last === undefined ? undefined : compactionOf(last);
    if (block === undefined) {
      throw new Error(
        `${ctx.model.provider ?? "unknown"} ${ctx.model.id} answered the compaction request without a compaction block (finish reason: ${finishReason}).`,
      );
    }
    if (!block.signed) {
      throw new Error(
        `${ctx.model.provider ?? "unknown"} ${ctx.model.id} answered the compaction request with an unsigned compaction block, which cannot be replayed.`,
      );
    }
  },
  gatewayOnlyError: (configured) =>
    `Anthropic compaction, a compaction request or a stored compaction block, only works on Anthropic, and this agent's gateway.only (${configured.join(", ")}) excludes anthropic, so eve did not send the history.`,
  gatewayVendor: "anthropic",
  isStandaloneRecord: isStandaloneAnthropicCompaction,
  isTrigger: (providerOptions) => providerOptions?.anthropic?.compaction !== undefined,
  recordAt: lastCompactionIndex,
  triggerOptions: () => ({ anthropic: { compaction: { type: "summarize" } } }),
});
