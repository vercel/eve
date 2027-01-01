import type { ModelMessage } from "ai";

import type { NativeCompactionProfile } from "#execution/model-port/model-profile.js";
import {
  createNativeCompactionProfile,
  stripAssistantParts,
} from "#execution/compaction/native-record.js";

const RECORD_KIND = "openai.compaction";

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

function isRecordPart(part: Exclude<ModelMessage["content"], string>[number]): boolean {
  return part.type === "custom" && part.kind === RECORD_KIND;
}

function holdsRecord(message: ModelMessage): boolean {
  return (
    message.role === "assistant" &&
    Array.isArray(message.content) &&
    message.content.some(isRecordPart)
  );
}

function isStandaloneRecord(message: ModelMessage): boolean {
  return (
    message.role === "assistant" &&
    Array.isArray(message.content) &&
    message.content.length > 0 &&
    message.content.every(isRecordPart)
  );
}

function lastRecordIndex(messages: readonly ModelMessage[]): number {
  return messages.findLastIndex(holdsRecord);
}

export function withoutOpenAICompaction<Message extends ModelMessage>(
  messages: readonly Message[],
): Message[] {
  return stripAssistantParts(messages, isRecordPart);
}

export function openaiUnreadableWarning(
  messages: readonly ModelMessage[],
  model: { readonly provider: string; readonly modelId: string },
): string | undefined {
  if (lastRecordIndex(messages) === -1) return undefined;
  return `The history holds an OpenAI compaction record that ${model.provider} ${model.modelId} cannot read, so eve leaves it out of the request and the model loses what it held. Switch back to the OpenAI Responses API, or compact again with a text strategy.`;
}

export const openaiNativeCompaction: NativeCompactionProfile = createNativeCompactionProfile({
  assertReply: (ctx, { messages }) => {
    const last = messages.at(-1);
    if (last === undefined || !holdsRecord(last)) {
      throw new Error(
        `${ctx.model.provider ?? "unknown"} ${ctx.model.id} answered the compaction request without a compaction record.`,
      );
    }
  },
  gatewayOnlyError: (configured) =>
    `OpenAI compaction, a compaction request or a stored record, only works on OpenAI, and this agent's gateway.only (${configured.join(", ")}) excludes openai, so eve did not send the history.`,
  gatewayVendor: "openai",
  isStandaloneRecord,
  isTrigger: (providerOptions) => providerOptions?.openai?.compactionTrigger === true,
  recordAt: lastRecordIndex,
  triggerOptions: () => ({ openai: { compactionTrigger: true } }),
});
