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
import { isObject } from "#shared/guards.js";
import type { JsonObject } from "#shared/json.js";

const TASK_ID_INPUT = "taskId";

export function assertNoOwnTaskIdInput(inputSchema: JsonObject | null, message: string): void {
  const properties = inputSchema?.properties;
  if (!isObject(properties) || !(TASK_ID_INPUT in properties)) return;
  throw new Error(
    `${message} inputSchema declares "${TASK_ID_INPUT}", which eve adds to a serve tool's model input to send a call to a running task. Rename the field.`,
  );
}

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

export function normalizeAgentPromptCache(
  value: unknown,
  message: string,
): AgentPromptCacheDefinition {
  const record = expectObjectRecord(
    value,
    `${message} "modelOptions.promptCache" must be an object.`,
  );
  expectOnlyKnownKeys(
    record,
    ["anthropic", "experimentalCacheAwareWaits"],
    `${message} In "modelOptions.promptCache":`,
  );
  const waits =
    record.experimentalCacheAwareWaits === undefined
      ? {}
      : {
          experimentalCacheAwareWaits: expectBoolean(
            record.experimentalCacheAwareWaits,
            `${message} "modelOptions.promptCache.experimentalCacheAwareWaits" must be a boolean.`,
          ),
        };
  if (record.anthropic === undefined) return waits;

  const anthropic = expectObjectRecord(
    record.anthropic,
    `${message} "modelOptions.promptCache.anthropic" must be an object.`,
  );
  expectOnlyKnownKeys(anthropic, ["ttl"], `${message} In "modelOptions.promptCache.anthropic":`);
  const ttl = anthropic.ttl;
  if (ttl === undefined) return { ...waits, anthropic: {} };
  if (!ANTHROPIC_PROMPT_CACHE_TTLS.includes(ttl as AnthropicPromptCacheTtl)) {
    throw new Error(
      `${message} "modelOptions.promptCache.anthropic.ttl" must be "5m" or "1h"; received ${JSON.stringify(ttl)}.`,
    );
  }
  return { ...waits, anthropic: { ttl: ttl as AnthropicPromptCacheTtl } };
}
