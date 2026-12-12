import type { ModelMessage, PrepareStepFunction, SystemModelMessage, ToolSet } from "ai";

import type { SessionAuthContext } from "#shared/session-types.js";
import type { HistoryState } from "#context/keys.js";
import type { ModelProfile } from "#execution/model-port/model-profile.js";
import {
  applyConversationCacheControl,
  applySystemCacheBreakpoint,
  mergeGatewayAutoCaching,
  omitGatewayAutoCaching,
} from "#execution/model-port/prompt-cache.js";
import { resolveCallProviderOptions } from "#execution/model-port/provider-safety.js";
import {
  CONTINUATION_MESSAGE,
  createFrameworkUserMessage,
  type HarnessModelMessage,
} from "#harness/messages.js";
import type { HarnessSession } from "#harness/types.js";
import { REPLY_TOOL_NAME } from "#protocol/reply-tool.js";
import type { HarnessTool, InstructionBlock } from "#shared/harness-definition.js";
import type { JsonObject } from "#shared/json.js";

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
    Object.entries(tools)
      .filter(([name]) => name !== REPLY_TOOL_NAME)
      .map(([name, tool]) => [
        name,
        {
          deferred: false,
          description: typeof tool.description === "string" ? tool.description : "",
          name,
        },
      ]),
  );
}

export function stripDisabledProviderToolOptions(
  providerOptions: Readonly<Record<string, JsonObject>> | undefined,
  removedTools: ReadonlySet<string>,
): Record<string, JsonObject> | undefined {
  if (providerOptions === undefined) return undefined;
  const copy: Record<string, JsonObject> = { ...providerOptions };
  if (removedTools.has("web_search")) {
    const openai = copy.openai;
    if (openai !== undefined && Array.isArray(openai.include)) {
      const filtered = openai.include.filter((item) => item !== "web_search_call.action.sources");
      copy.openai =
        filtered.length === 0
          ? Object.fromEntries(Object.entries(openai).filter(([key]) => key !== "include"))
          : { ...openai, include: filtered };
    }
  }
  return copy;
}

export function prepareStepRequest(input: {
  readonly agentTag?: string;
  readonly auth?: SessionAuthContext | null;
  readonly messages: readonly ModelMessage[];
  readonly profile: ModelProfile;
  readonly providerOptions?: Record<string, JsonObject>;
  readonly session: HarnessSession;
}): NonNullable<Awaited<ReturnType<PrepareStepFunction<ToolSet>>>> {
  const { profile } = input;
  const result: NonNullable<Awaited<ReturnType<PrepareStepFunction<ToolSet>>>> = {
    messages: profile.anthropicCache
      ? applyConversationCacheControl(input.messages, profile.anthropicCache)
      : [...input.messages],
  };

  const providerOptions = resolveCallProviderOptions({
    agentTag: input.agentTag,
    auth: input.auth ?? null,
    profile,
    providerOptions: input.providerOptions,
    session: input.session,
  });
  if (profile.gateway && profile.anthropicCache === undefined) {
    result.providerOptions = mergeGatewayAutoCaching(
      providerOptions,
      profile.provider,
    ) as NonNullable<typeof result.providerOptions>;
  } else if (providerOptions !== undefined) {
    result.providerOptions = (
      profile.gateway ? omitGatewayAutoCaching(providerOptions) : providerOptions
    ) as NonNullable<typeof result.providerOptions>;
  }

  return result;
}

export type InstructionEntry = string | InstructionBlock;

export function modelInstructions(input: {
  readonly instructions: string | readonly InstructionEntry[];
  readonly profile: Pick<ModelProfile, "anthropicCache" | "gateway" | "provider">;
  readonly extraSystemNote?: string;
}): SystemModelMessage | SystemModelMessage[] | string | undefined {
  const { anthropicCache } = input.profile;
  const note = input.extraSystemNote ?? "";

  if (anthropicCache === undefined && typeof input.instructions === "string" && note === "") {
    return input.instructions === "" ? undefined : input.instructions;
  }

  const raw = typeof input.instructions === "string" ? [input.instructions] : input.instructions;
  const leadingEmptyBase =
    raw.length > 0 && (typeof raw[0] === "string" ? raw[0] === "" : raw[0]!.text === "");

  const blocks: InstructionBlock[] = [];
  let hasExplicitCacheControl = false;
  for (const entry of raw) {
    const text = typeof entry === "string" ? entry : entry.text;
    if (text === "") continue;
    const cacheControl = typeof entry === "string" ? undefined : entry.cacheControl;
    if (cacheControl === true) {
      hasExplicitCacheControl = true;
      blocks.push({ cacheControl: true, text });
    } else {
      blocks.push({ text });
    }
  }
  if (note !== "") blocks.push({ text: note });
  if (blocks.length === 0) return undefined;

  const autoMarkBase =
    anthropicCache !== undefined && !hasExplicitCacheControl && !leadingEmptyBase;
  const messages = blocks.map((block, index): SystemModelMessage => {
    const base: SystemModelMessage = { content: block.text, role: "system" };
    const shouldMark =
      anthropicCache !== undefined &&
      (block.cacheControl === true || (autoMarkBase && index === 0));
    return shouldMark ? applySystemCacheBreakpoint([base], anthropicCache)[0]! : base;
  });
  return messages.length > 1 ? messages : messages[0];
}

export function withTrailingUserNote(
  messages: readonly ModelMessage[],
  note?: string,
  profile?: Pick<ModelProfile, "rejectsAssistantFinalPrompt">,
): ModelMessage[] {
  if (note) {
    return [...messages, createFrameworkUserMessage("execution.retry", note)];
  }
  if (profile?.rejectsAssistantFinalPrompt && messages.at(-1)?.role === "assistant") {
    return [
      ...messages,
      createFrameworkUserMessage("execution.continuation", CONTINUATION_MESSAGE),
    ];
  }
  return [...messages];
}
