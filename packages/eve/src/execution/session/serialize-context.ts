import { adoptLegacyStateLayout } from "#backcompat/state-layout/adopt-legacy-state-layout.js";
import { type AlsContext, ContextContainer } from "#context/container.js";
import { BUNDLE_CONTEXT_KEY_NAME, SESSION_AGENT_CONTEXT_KEY_NAME } from "#context/key-names.js";
import { AgentIdentityKey, DynamicSubagentAgentConfigKey } from "#context/keys.js";
import {
  assertCompatibleStateLayout,
  deserializeValidatedCoreEntries,
  IncompatibleStateLayoutError,
  serializeCoreEntries,
  STATE_LAYOUT_KEY,
  STATE_LAYOUT_VERSION,
} from "#context/serialize.js";
import { resolveSessionAgent } from "#execution/session/session-agent-resolution.js";
import {
  readAgentReference,
  SessionAgentKey,
  writeAgentReference,
} from "#execution/session/session-agent-key.js";
import type { SessionAgent } from "#execution/session/session-agent.js";
import { configuredModelIdOf } from "#models/options.js";
import type { DynamicSubagentAgentConfig } from "#shared/dynamic-agent-config.js";

export { IncompatibleStateLayoutError };

const AGENT_FIELDS: ReadonlySet<string> = new Set([
  BUNDLE_CONTEXT_KEY_NAME,
  SESSION_AGENT_CONTEXT_KEY_NAME,
]);

export function serializeContext(ctx: AlsContext): Record<string, unknown> {
  const data = serializeCoreEntries(ctx, AGENT_FIELDS);
  let agent: SessionAgent | undefined;
  for (const [key, value] of ctx.entries()) {
    if (key.name === SessionAgentKey.name) {
      agent = value as SessionAgent;
      break;
    }
  }
  if (agent !== undefined) {
    const [name, reference] = writeAgentReference(agent.reference);
    data[name] = reference;
    data[STATE_LAYOUT_KEY] = STATE_LAYOUT_VERSION;
  }
  return data;
}

export async function deserializeContext(
  serialized: Record<string, unknown>,
): Promise<ContextContainer> {
  let data = serialized;
  const ctx = new ContextContainer();

  assertCompatibleStateLayout(data);
  const reference = readAgentReference(data);
  if (reference !== undefined) {
    const rawDynamicConfig = data[DynamicSubagentAgentConfigKey.name];
    const dynamicSubagentAgentConfig =
      typeof rawDynamicConfig === "object" && rawDynamicConfig !== null
        ? (rawDynamicConfig as DynamicSubagentAgentConfig)
        : undefined;
    const agent = await resolveSessionAgent(
      reference,
      dynamicSubagentAgentConfig !== undefined ? { dynamicSubagentAgentConfig } : undefined,
    );
    if (
      (agent.hostMetadata !== undefined || agent.source !== undefined) &&
      data[STATE_LAYOUT_KEY] === undefined
    ) {
      data = await adoptLegacyStateLayout(data, agent);
    }
    ctx.set(SessionAgentKey, agent);
    const defaultModelId = configuredModelIdOf(agent.config?.model);
    ctx.setVirtualContext(AgentIdentityKey, {
      ...(defaultModelId !== undefined && { defaultModelId }),
      id: agent.id,
      ...(agent.name !== undefined && { name: agent.name }),
      ...(agent.nodeId !== undefined && { nodeId: agent.nodeId }),
    });
  }

  return await deserializeValidatedCoreEntries(data, ctx, AGENT_FIELDS);
}
