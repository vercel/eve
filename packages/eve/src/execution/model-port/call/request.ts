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
import type { JsonObject } from "#shared/json.js";

export interface RequestMessages {
  readonly history: readonly HarnessModelMessage[];
  readonly historyState: HistoryState;
  readonly nonSystemMessages: readonly ModelMessage[];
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

export function cacheWaitGuidance(
  profile: Pick<ModelProfile, "anthropicCache" | "gateway" | "provider">,
  enabled: boolean | undefined,
  providerOptions: Record<string, JsonObject> | undefined,
  offersTaskWait: boolean,
): string | undefined {
  if (!enabled || !offersTaskWait) return undefined;
  const ttl =
    profile.anthropicCache?.ttl ??
    (profile.gateway &&
    profile.provider === "anthropic" &&
    (providerOptions?.gateway?.caching ?? "auto") === "auto"
      ? "5m"
      : undefined);
  if (!ttl) return undefined;
  const budget = ttl === "5m" ? 240 : 3000;
  return `Prompt cache: unchanged prefixes normally expire ${ttl} after the last matching model request. Hits refresh them; tool activity and child requests do not reliably refresh your history. Allow for generation and tool time. For a large context and a bounded wait likely to cross expiry, consider eve__task_wait timeoutSeconds=${budget} or less, or a similar sleep interval if a check is needed. Each wake costs another model call. Prefer one event-driven wait for unknown or very long jobs. Never shorten a requested delay, poll rapidly, or send progress just to keep the cache warm.`;
}

export function modelInstructions(input: {
  readonly instructions: string | readonly string[];
  readonly profile: Pick<ModelProfile, "anthropicCache" | "gateway" | "provider">;
  readonly extraSystemNote?: string;
  readonly waitGuidance?: string;
}): SystemModelMessage | SystemModelMessage[] | string | undefined {
  const { anthropicCache, gateway, provider } = input.profile;
  const [base = "", ...own] =
    typeof input.instructions === "string" ? [input.instructions] : input.instructions;
  const note = [input.waitGuidance, input.extraSystemNote].filter(Boolean).join("\n\n");

  const gatewayAnchorsFirstMessage = gateway && provider === "anthropic";
  if (anthropicCache === undefined && typeof input.instructions === "string" && note === "") {
    return input.instructions;
  }
  if (anthropicCache === undefined && !gatewayAnchorsFirstMessage) {
    return systemMessage([base, ...own, note]);
  }

  const baseMessage = systemMessage([base]);
  const ownMessage = systemMessage([...own, note]);
  const messages = [
    ...(baseMessage === undefined
      ? []
      : anthropicCache
        ? applySystemCacheBreakpoint([baseMessage], anthropicCache)
        : [baseMessage]),
    ...(ownMessage === undefined ? [] : [ownMessage]),
  ];
  return messages.length > 1 ? messages : messages[0];
}

function systemMessage(parts: readonly string[]): SystemModelMessage | undefined {
  const content = parts.filter((part) => part !== "").join("\n\n");
  return content === "" ? undefined : { role: "system", content };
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
