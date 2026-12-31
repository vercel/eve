import {
  expectBoolean,
  expectObjectRecord,
  expectOnlyKnownKeys,
  expectString,
} from "#internal/authored-module.js";
import {
  ANTHROPIC_PROMPT_CACHE_TTLS,
  type AgentPromptCacheDefinition,
  type AnthropicPromptCacheTtl,
} from "#shared/agent-definition.js";

export function normalizeInstructionsDefinition(
  value: unknown,
  message: string,
): { readonly content: string; readonly role: "system" | "user" } {
  const record = expectObjectRecord(value, message);
  expectOnlyKnownKeys(record, ["content", "role"], message);

  const role = record.role === undefined ? "system" : expectString(record.role, message);
  if (role !== "system" && role !== "user") {
    throw new Error(`${message} Expected "role" to be one of: system, user.`);
  }
  return {
    content: expectString(record.content, message),
    role,
  };
}

export function normalizeExperimentalCacheAwareWaits(value: unknown, message: string): boolean {
  return expectBoolean(
    value,
    `${message} "modelOptions.experimentalCacheAwareWaits" must be a boolean.`,
  );
}

export function normalizeAgentPromptCache(
  value: unknown,
  message: string,
): AgentPromptCacheDefinition {
  const record = expectObjectRecord(
    value,
    `${message} "modelOptions.promptCache" must be an object.`,
  );
  expectOnlyKnownKeys(record, ["anthropic"], `${message} In "modelOptions.promptCache":`);
  if (record.anthropic === undefined) return {};

  const anthropic = expectObjectRecord(
    record.anthropic,
    `${message} "modelOptions.promptCache.anthropic" must be an object.`,
  );
  expectOnlyKnownKeys(anthropic, ["ttl"], `${message} In "modelOptions.promptCache.anthropic":`);
  const ttl = anthropic.ttl;
  if (ttl === undefined) return { anthropic: {} };
  if (!ANTHROPIC_PROMPT_CACHE_TTLS.includes(ttl as AnthropicPromptCacheTtl)) {
    throw new Error(
      `${message} "modelOptions.promptCache.anthropic.ttl" must be "5m" or "1h"; received ${JSON.stringify(ttl)}.`,
    );
  }
  return { anthropic: { ttl: ttl as AnthropicPromptCacheTtl } };
}
