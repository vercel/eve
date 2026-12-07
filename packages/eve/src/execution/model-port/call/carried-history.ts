import type { ModelMessage, ProviderMetadata, TextStreamPart, ToolSet } from "ai";

import type { SettledEagerCall } from "#execution/tool-port/eager-inline-calls.js";
import type { HarnessModelMessage } from "#harness/messages.js";
import { isPlainRecord } from "#shared/guards.js";
import { mergeObjects } from "#shared/objects.js";

type AssistantPart = Exclude<
  Extract<ModelMessage, { role: "assistant" }>["content"],
  string
>[number];
type CarriedMessages = readonly [
  Extract<HarnessModelMessage, { role: "assistant" }>,
  Extract<HarnessModelMessage, { role: "tool" }>,
];

type RecordedPart =
  | {
      ended: boolean;
      providerMetadata?: ProviderMetadata;
      text: string;
      readonly type: "reasoning" | "text";
    }
  | {
      readonly input: unknown;
      readonly providerMetadata?: ProviderMetadata;
      readonly toolCallId: string;
      readonly toolName: string;
      readonly type: "tool-call";
    };

export interface CarriedHistoryRecorder {
  wrap(stream: AsyncIterable<TextStreamPart<ToolSet>>): AsyncIterable<TextStreamPart<ToolSet>>;
  buildMessages(calls: readonly SettledEagerCall[]): CarriedMessages | undefined;
}

export function createCarriedHistoryRecorder(): CarriedHistoryRecorder {
  const parts: RecordedPart[] = [];
  const activeReasoning = new Map<string, Extract<RecordedPart, { type: "reasoning" | "text" }>>();
  const activeText = new Map<string, Extract<RecordedPart, { type: "reasoning" | "text" }>>();

  const upsertText = (
    active: Map<string, Extract<RecordedPart, { type: "reasoning" | "text" }>>,
    type: "reasoning" | "text",
    id: string,
    providerMetadata: ProviderMetadata | undefined,
  ) => {
    let entry = active.get(id);
    if (entry === undefined) {
      entry = {
        ended: false,
        ...(providerMetadata !== undefined && { providerMetadata }),
        text: "",
        type,
      };
      active.set(id, entry);
      parts.push(entry);
    } else if (providerMetadata !== undefined) {
      entry.providerMetadata = mergeMetadata(entry.providerMetadata, providerMetadata);
    }
    return entry;
  };

  const endText = (
    active: Map<string, Extract<RecordedPart, { type: "reasoning" | "text" }>>,
    id: string,
    providerMetadata: ProviderMetadata | undefined,
  ) => {
    const entry = active.get(id);
    if (entry === undefined) return;
    if (providerMetadata !== undefined) {
      entry.providerMetadata = mergeMetadata(entry.providerMetadata, providerMetadata);
    }
    entry.ended = true;
    active.delete(id);
  };

  const observe = (part: TextStreamPart<ToolSet>) => {
    switch (part.type) {
      case "reasoning-start":
        upsertText(activeReasoning, "reasoning", part.id, part.providerMetadata);
        return;
      case "reasoning-delta":
        upsertText(activeReasoning, "reasoning", part.id, part.providerMetadata).text += part.text;
        return;
      case "reasoning-end":
        endText(activeReasoning, part.id, part.providerMetadata);
        return;
      case "text-start":
        upsertText(activeText, "text", part.id, part.providerMetadata);
        return;
      case "text-delta":
        upsertText(activeText, "text", part.id, part.providerMetadata).text += part.text;
        return;
      case "text-end":
        endText(activeText, part.id, part.providerMetadata);
        return;
      case "tool-call":
        if (part.providerExecuted === true) return;
        parts.push({
          input: part.input,
          ...(part.providerMetadata !== undefined && { providerMetadata: part.providerMetadata }),
          toolCallId: part.toolCallId,
          toolName: part.toolName,
          type: "tool-call",
        });
        return;
      default:
        return;
    }
  };

  return {
    async *wrap(stream) {
      for await (const part of stream) {
        observe(part);
        yield part;
      }
    },

    buildMessages(calls) {
      const carried = calls.filter((entry) => entry.outcome.settled.length > 0);
      if (carried.length === 0) return undefined;
      const carriedIds = new Set(carried.map(({ call }) => call.toolCallId));
      const rawToolNames = new Map<string, string>();
      let lastCarriedIndex = -1;
      for (let i = 0; i < parts.length; i++) {
        const part = parts[i]!;
        if (part.type === "tool-call" && carriedIds.has(part.toolCallId)) {
          rawToolNames.set(part.toolCallId, part.toolName);
          lastCarriedIndex = i;
        }
      }

      const assistantContent: AssistantPart[] = [];
      const emittedIds = new Set<string>();
      let pendingReasoning: AssistantPart[] = [];
      let sawDroppedTool = false;
      let droppedThoughtSignatures: ProviderMetadata | undefined;

      const flushReasoning = () => {
        if (pendingReasoning.length > 0) {
          assistantContent.push(...pendingReasoning);
          pendingReasoning = [];
        }
        sawDroppedTool = false;
      };

      for (let i = 0; i <= lastCarriedIndex; i++) {
        const part = parts[i]!;
        if (part.type === "reasoning") {
          if (!part.ended) continue;
          if (sawDroppedTool) {
            pendingReasoning = [];
            sawDroppedTool = false;
          }
          pendingReasoning.push({
            ...(part.providerMetadata !== undefined && { providerOptions: part.providerMetadata }),
            text: part.text,
            type: "reasoning",
          });
        } else if (part.type === "text") {
          if (!part.ended || (part.text.length === 0 && part.providerMetadata === undefined)) {
            continue;
          }
          flushReasoning();
          assistantContent.push({
            ...(part.providerMetadata !== undefined && { providerOptions: part.providerMetadata }),
            text: part.text,
            type: "text",
          });
        } else if (part.type === "tool-call") {
          if (carriedIds.has(part.toolCallId) && !emittedIds.has(part.toolCallId)) {
            emittedIds.add(part.toolCallId);
            flushReasoning();
            const providerOptions =
              emittedIds.size === 1 && droppedThoughtSignatures !== undefined
                ? mergeMetadata(droppedThoughtSignatures, part.providerMetadata)
                : part.providerMetadata;
            droppedThoughtSignatures = undefined;
            assistantContent.push({
              input: part.input,
              ...(providerOptions !== undefined && { providerOptions }),
              toolCallId: part.toolCallId,
              toolName: part.toolName,
              type: "tool-call",
            });
          } else {
            if (pendingReasoning.length > 0) sawDroppedTool = true;
            if (emittedIds.size === 0 && part.providerMetadata !== undefined) {
              droppedThoughtSignatures = collectThoughtSignatures(
                droppedThoughtSignatures,
                part.providerMetadata,
              );
            }
          }
        }
      }

      for (const { call } of carried) {
        if (emittedIds.has(call.toolCallId)) continue;
        assistantContent.push({
          input: call.input,
          toolCallId: call.toolCallId,
          toolName: call.toolName,
          type: "tool-call",
        });
      }

      const toolContent = carried.flatMap(({ call, outcome }) => {
        const toolName = rawToolNames.get(call.toolCallId) ?? call.toolName;
        return outcome.settled.map(({ part }) => ({ ...part, toolName }));
      });

      return [
        { content: assistantContent, role: "assistant" },
        { content: toolContent, role: "tool" },
      ];
    },
  };
}

function mergeMetadata(
  base: ProviderMetadata | undefined,
  overrides: ProviderMetadata | undefined,
): ProviderMetadata | undefined {
  if (base === undefined) return overrides;
  if (overrides === undefined) return base;
  return mergeObjects(base, overrides) as ProviderMetadata;
}

function collectThoughtSignatures(
  existing: ProviderMetadata | undefined,
  metadata: ProviderMetadata,
): ProviderMetadata | undefined {
  let result: Record<string, ProviderMetadata[string]> | undefined =
    existing === undefined ? undefined : { ...existing };
  for (const [provider, value] of Object.entries(metadata)) {
    if (!isPlainRecord(value)) continue;
    const signature = value.thoughtSignature;
    if (typeof signature !== "string" || signature.length === 0) continue;
    result ??= {};
    result[provider] ??= { thoughtSignature: signature };
  }
  return result;
}
