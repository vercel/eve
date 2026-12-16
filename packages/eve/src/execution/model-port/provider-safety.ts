import type { SessionAuthContext } from "#shared/session-types.js";
import type { ModelProfile } from "#execution/model-port/model-profile.js";
import { omitPromptCaching } from "#execution/model-port/prompt-cache.js";
import type { HarnessSession } from "#harness/types.js";
import { invocationOwnerKey } from "#execution/invocation/metadata.js";
import type { ContextAccessor } from "#context/key.js";
import { resolveConversationId } from "#context/conversation-identity.js";
import { isObject } from "#shared/guards.js";
import { mergeObjects } from "#shared/objects.js";
import { sha256Base64Url } from "#shared/sha256.js";

const MAX_GATEWAY_TAGS = 10;

export function mergeProviderSafetyIdentifier(
  provider: string,
  providerOptions: Readonly<Record<string, unknown>> | undefined,
  auth: SessionAuthContext | null,
): Record<string, unknown> | undefined {
  if (auth === null) {
    return providerOptions;
  }

  const ownerKey = invocationOwnerKey(auth);
  const defaults =
    provider === "openai"
      ? { openai: { safetyIdentifier: ownerKey } }
      : provider === "anthropic"
        ? { anthropic: { metadata: { userId: ownerKey } } }
        : undefined;

  return defaults === undefined ? providerOptions : mergeObjects(defaults, providerOptions);
}

export function mergeGatewayTranscriptSuppression(
  providerOptions: Readonly<Record<string, unknown>> | undefined,
  suppress: boolean | undefined,
): Record<string, unknown> | undefined {
  if (suppress !== true) return providerOptions;
  const gateway = providerOptions?.gateway;
  const gatewayOptions = isObject(gateway) ? gateway : undefined;
  if (gatewayOptions?.transcripts === false) return providerOptions;
  return {
    ...providerOptions,
    gateway: {
      ...gatewayOptions,
      transcripts: false,
    },
  };
}

export function resolveCallProviderOptions(input: {
  readonly agentTag?: string;
  readonly auth: SessionAuthContext | null;
  readonly ctx?: Pick<ContextAccessor, "get">;
  readonly overrides?: Readonly<Record<string, Readonly<Record<string, unknown>>>>;
  readonly profile: ModelProfile;
  readonly promptCache?: "none";
  readonly providerOptions: Readonly<Record<string, unknown>> | undefined;
  readonly session: Pick<HarnessSession, "rootSessionId" | "sessionId">;
  readonly suppressGatewayTranscripts?: boolean;
}): Record<string, unknown> | undefined {
  const { agentTag, overrides, profile, session } = input;
  const noCache = input.promptCache === "none";
  const baseOptions = noCache ? omitPromptCaching(input.providerOptions) : input.providerOptions;
  const providerOptions = mergeProviderSafetyIdentifier(profile.provider, baseOptions, input.auth);
  const withSession = profile.gateway
    ? mergeGatewaySessionId(
        providerOptions,
        resolveConversationId(session.rootSessionId ?? session.sessionId, input.ctx),
        noCache,
      )
    : !noCache && PROMPT_CACHE_KEY_PROVIDERS.has(profile.provider)
      ? mergeOpenAIPromptCacheKey(providerOptions, session.sessionId)
      : providerOptions;
  let options = withSession;
  if (overrides !== undefined) {
    const base = { ...withSession };
    options = {
      ...base,
      ...Object.fromEntries(
        Object.entries(overrides).map(([provider, override]) => [
          provider,
          { ...(base[provider] as Record<string, unknown>), ...override },
        ]),
      ),
    };
  }
  if (!profile.gateway) return options;
  options = mergeGatewayTranscriptSuppression(options, input.suppressGatewayTranscripts);
  if (agentTag === undefined) return options;

  const gateway = options?.gateway as Record<string, unknown> | undefined;
  const tags: readonly unknown[] = Array.isArray(gateway?.tags) ? gateway.tags : [];
  return tags.length >= MAX_GATEWAY_TAGS || tags.includes(agentTag)
    ? options
    : { ...options, gateway: { ...gateway, tags: [...tags, agentTag] } };
}

const PROMPT_CACHE_KEY_PROVIDERS: ReadonlySet<string> = new Set(["openai", "codex"]);

function mergeOpenAIPromptCacheKey(
  providerOptions: Readonly<Record<string, unknown>> | undefined,
  sessionId: string,
): Record<string, unknown> {
  const promptCacheKey = sha256Base64Url(sessionId);
  return mergeObjects({ openai: { promptCacheKey } }, providerOptions);
}

function mergeGatewaySessionId(
  providerOptions: Readonly<Record<string, unknown>> | undefined,
  conversationId: string,
  disableAffinity: boolean,
): Record<string, unknown> | undefined {
  const gateway = providerOptions?.gateway;
  const gatewayOptions = isObject(gateway) ? gateway : undefined;
  const hasSessionId =
    typeof gatewayOptions?.sessionId === "string" && gatewayOptions.sessionId.trim().length > 0;
  if (hasSessionId && (!disableAffinity || gatewayOptions?.sessionAffinity === false)) {
    return providerOptions;
  }

  return {
    ...providerOptions,
    gateway: {
      ...gatewayOptions,
      ...(!hasSessionId && { sessionId: conversationId }),
      ...(disableAffinity && { sessionAffinity: false }),
    },
  };
}
