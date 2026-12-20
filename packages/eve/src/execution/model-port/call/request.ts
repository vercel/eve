import type {
  FilePart,
  ModelMessage,
  PrepareStepFunction,
  SystemModelMessage,
  ToolResultPart,
  ToolSet,
} from "ai";

import type { ContextAccessor } from "#context/key.js";
import type { HistoryState } from "#context/keys.js";
import {
  applyConversationCacheControl,
  applySystemCacheBreakpoint,
  omitGatewayAutoCaching,
  supportsMultiSystemCacheBreakpoints,
  type ModelProfile,
} from "#execution/model-port/prompt-cache.js";
import { resolveCallProviderOptions } from "#execution/model-port/provider-safety.js";
import {
  CONTINUATION_MESSAGE,
  createFrameworkUserMessage,
  type HarnessModelMessage,
  TOOL_RESULT_BOUNDARY,
} from "#harness/messages.js";
import type { HarnessSession } from "#harness/types.js";
import type { AgentReasoningDefinition } from "#shared/agent-definition.js";
import type { HarnessTool, InstructionBlock } from "#shared/harness-definition.js";
import { isObject } from "#shared/guards.js";
import type { JsonObject } from "#shared/json.js";
import type { SessionAuthContext } from "#shared/session-types.js";

export interface RequestMessages {
  readonly history: readonly HarnessModelMessage[];
  readonly historyState: HistoryState;
  readonly nonSystemMessages: readonly ModelMessage[];
}

export function publicToolsFromToolSet(
  tools: ToolSet | undefined,
): Readonly<Record<string, HarnessTool>> {
  if (tools === undefined) return {};
  return Object.fromEntries(
    Object.entries(tools).map(([name, tool]) => [
      name,
      {
        description: typeof tool.description === "string" ? tool.description : "",
        name,
        visibility: "direct" as const,
      },
    ]),
  );
}

function withGatewayAnthropicThinking(
  profile: ModelProfile,
  reasoning: AgentReasoningDefinition | undefined,
  providerOptions: Record<string, JsonObject> | undefined,
): Record<string, JsonObject> | undefined {
  if (
    !profile.gateway ||
    profile.provider !== "anthropic" ||
    reasoning === undefined ||
    reasoning === "none" ||
    reasoning === "provider-default"
  ) {
    return providerOptions;
  }
  const existingAnthropic = providerOptions?.anthropic;
  if (isObject(existingAnthropic) && existingAnthropic.thinking !== undefined) {
    return providerOptions;
  }
  return {
    ...providerOptions,
    anthropic: {
      ...(isObject(existingAnthropic) ? existingAnthropic : undefined),
      thinking: { display: "summarized", type: "adaptive" },
    },
  };
}

export function prepareStepRequest(input: {
  readonly agentTag?: string;
  readonly auth?: SessionAuthContext | null;
  readonly ctx?: Pick<ContextAccessor, "get">;
  readonly messages: readonly ModelMessage[];
  readonly profile: ModelProfile;
  readonly promptCache?: "none";
  readonly providerOptions?: Record<string, JsonObject>;
  readonly reasoning?: AgentReasoningDefinition;
  readonly session: HarnessSession;
  readonly suppressGatewayTranscripts?: boolean;
}): NonNullable<Awaited<ReturnType<PrepareStepFunction<ToolSet>>>> {
  const { profile } = input;
  const withThinking = withGatewayAnthropicThinking(
    profile,
    input.reasoning,
    input.providerOptions,
  );
  const resolved = resolveCallProviderOptions({
    agentTag: input.agentTag,
    auth: input.auth ?? null,
    ctx: input.ctx,
    profile,
    ...(input.promptCache !== undefined && { promptCache: input.promptCache }),
    providerOptions: withThinking,
    session: input.session,
    suppressGatewayTranscripts: input.suppressGatewayTranscripts,
  });
  const effective =
    profile.gateway && profile.anthropicCache !== undefined && resolved !== undefined
      ? omitGatewayAutoCaching(resolved)
      : resolved;
  return {
    messages: profile.anthropicCache
      ? applyConversationCacheControl(input.messages, profile.anthropicCache)
      : [...input.messages],
    ...(effective !== undefined && {
      providerOptions: effective as NonNullable<
        NonNullable<Awaited<ReturnType<PrepareStepFunction<ToolSet>>>>["providerOptions"]
      >,
    }),
  };
}

export type InstructionEntry = string | InstructionBlock;

export function modelInstructions(input: {
  readonly disableCache?: boolean;
  readonly instructions: string | readonly InstructionEntry[];
  readonly profile: Pick<ModelProfile, "anthropicCache" | "gateway" | "provider">;
  readonly extraSystemNote?: string;
}): SystemModelMessage | SystemModelMessage[] | string | undefined {
  const { anthropicCache } = input.profile;
  const note = input.extraSystemNote ?? "";
  if (!anthropicCache && typeof input.instructions === "string" && !note) {
    return input.instructions || undefined;
  }
  const raw = typeof input.instructions === "string" ? [input.instructions] : input.instructions;
  const leadingEmptyBase = raw.length > 0 && !(typeof raw[0] === "string" ? raw[0] : raw[0]!.text);
  const blocks: InstructionBlock[] = [];
  let hasExplicitCacheControl = false;
  for (const entry of raw) {
    const text = typeof entry === "string" ? entry : entry.text;
    if (!text) continue;
    const cacheControl = typeof entry !== "string" && entry.cacheControl === true;
    if (cacheControl) hasExplicitCacheControl = true;
    blocks.push(cacheControl ? { cacheControl: true, text } : { text });
  }
  if (note) blocks.push({ text: note });
  if (!blocks.length) return undefined;
  if (input.disableCache === true || !supportsMultiSystemCacheBreakpoints(input.profile)) {
    return { content: blocks.map((block) => block.text).join("\n\n"), role: "system" };
  }
  const autoMarkBase = anthropicCache && !hasExplicitCacheControl && !leadingEmptyBase;
  const messages = blocks.map((block, index): SystemModelMessage => {
    const base: SystemModelMessage = { content: block.text, role: "system" };
    return anthropicCache && (block.cacheControl || (autoMarkBase && index === 0))
      ? applySystemCacheBreakpoint([base], anthropicCache)[0]!
      : base;
  });
  return messages.length > 1 ? messages : messages[0];
}

type ToolOutputContentPart = Extract<
  ToolResultPart["output"],
  { readonly type: "content" }
>["value"][number];

export function moveToolResultFilesToUserMessages(
  messages: readonly ModelMessage[],
): ModelMessage[] {
  const moved: ModelMessage[] = [];
  let files: FilePart[] = [];
  const flush = () => {
    if (!files.length) return;
    moved.push(
      createFrameworkUserMessage("context.state", [
        { text: "Files returned by the preceding tool results:", type: "text" },
        ...files,
      ]),
    );
    files = [];
  };
  for (const message of messages) {
    if (message.role !== "tool") {
      flush();
      moved.push(message);
      continue;
    }
    moved.push({
      ...message,
      content: message.content.map((part) => {
        if (part.type !== "tool-result" || part.output.type !== "content") return part;
        const value = part.output.value.map((entry): ToolOutputContentPart => {
          if (entry.type !== "file") return entry;
          const file = { data: entry.data, mediaType: entry.mediaType, type: "file" } as FilePart;
          if (entry.filename !== undefined) file.filename = entry.filename;
          files.push(file);
          return {
            text: `Attached file ${entry.filename ?? "file"} (${entry.mediaType}) follows this tool result.`,
            type: "text",
          };
        });
        return { ...part, output: { ...part.output, value } };
      }),
    });
  }
  flush();
  return moved;
}

export function withToolResultBoundary(
  messages: readonly ModelMessage[],
  profile?: Partial<Pick<ModelProfile, "rejectsAssistantFinalPrompt">>,
): ModelMessage[] {
  if (profile?.rejectsAssistantFinalPrompt !== true) return [...messages];
  const out: ModelMessage[] = [];
  for (let i = 0; i < messages.length; i += 1) {
    const message = messages[i]!;
    if (message.role === "user" && out.at(-1)?.role === "tool") {
      for (let j = i; j < messages.length && messages[j]!.role === "user"; j += 1) {
        const kind = (messages[j] as { readonly kind?: string }).kind;
        if (kind === undefined || kind === "user") {
          out.push({ content: TOOL_RESULT_BOUNDARY, role: "assistant" });
          break;
        }
      }
    }
    out.push(message);
  }
  return out;
}

export function withTrailingUserNote(
  messages: readonly ModelMessage[],
  note?: string,
  profile?: Partial<Pick<ModelProfile, "filesOutsideToolResults" | "rejectsAssistantFinalPrompt">>,
): ModelMessage[] {
  const base = profile?.filesOutsideToolResults
    ? moveToolResultFilesToUserMessages(messages)
    : messages;
  const encoded = profile?.rejectsAssistantFinalPrompt
    ? withToolResultBoundary(base, profile)
    : [...base];
  if (note) return [...encoded, createFrameworkUserMessage("execution.retry", note)];
  return profile?.rejectsAssistantFinalPrompt && encoded.at(-1)?.role === "assistant"
    ? [...encoded, createFrameworkUserMessage("execution.continuation", CONTINUATION_MESSAGE)]
    : encoded;
}
