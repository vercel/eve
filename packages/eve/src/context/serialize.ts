import { type AlsContext, ContextContainer } from "#context/container.js";
import { resolveKey } from "#context/key.js";
import { BUNDLE_CONTEXT_KEY_NAME, SESSION_AGENT_CONTEXT_KEY_NAME } from "#context/key-names.js";
import { coreHost } from "#context/core-host.js";
import { createLogger, logError } from "#context/logging.js";
import {
  readAgentReference,
  SessionAgentKey,
  writeAgentReference,
} from "#runtime/sessions/session-agent-key.js";
import { resolveHeldSessionAgent, type SessionAgent } from "#runtime/sessions/session-agent.js";

const log = createLogger("context.serialize");
const STATE_LAYOUT_KEY = "eve.stateLayout";
const STATE_LAYOUT_VERSION = 1;
const AGENT_FIELDS: ReadonlySet<string> = new Set([
  BUNDLE_CONTEXT_KEY_NAME,
  SESSION_AGENT_CONTEXT_KEY_NAME,
]);

export function serializeContext(ctx: AlsContext): Record<string, unknown> {
  const data: Record<string, unknown> = {};
  let holdsAgent = false;
  for (const [key, value] of ctx.entries()) {
    try {
      if (key.name === SessionAgentKey.name) {
        const [name, reference] = writeAgentReference((value as SessionAgent).reference);
        data[name] = reference;
        holdsAgent = true;
        continue;
      }
      data[key.name] = key.codec ? key.codec.serialize(value) : value;
    } catch (error) {
      logError(log, "failed to serialize context key", error, { key: key.name });
      throw error;
    }
  }
  if (holdsAgent || Object.keys(data).some((name) => name.startsWith("eve:mount."))) {
    data[STATE_LAYOUT_KEY] = STATE_LAYOUT_VERSION;
  }
  return data;
}

export async function deserializeContext(
  serialized: Record<string, unknown>,
  initial?: ContextContainer,
): Promise<ContextContainer> {
  let data = serialized;
  const ctx = initial ?? new ContextContainer();

  if (data[STATE_LAYOUT_KEY] !== undefined && data[STATE_LAYOUT_KEY] !== STATE_LAYOUT_VERSION) {
    throw new IncompatibleStateLayoutError();
  }
  if (
    data[STATE_LAYOUT_KEY] === undefined &&
    Object.keys(data).some((name) => data[name] !== undefined && name.startsWith("eve:mount."))
  ) {
    throw new IncompatibleStateLayoutError();
  }
  const reference = readAgentReference(data);
  if (reference !== undefined) {
    const resolver = coreHost().sessionAgentResolver;
    const agent =
      resolver !== undefined
        ? await resolver.resolveSessionAgent(reference)
        : reference.kind === "runtime"
          ? resolveHeldSessionAgent(reference.id)
          : (() => {
              throw new Error(
                "Deserializing a compiled bundle agent requires CoreHost.sessionAgentResolver (import #runtime/register-eve-host.js).",
              );
            })();
    if (
      agent.compiled !== undefined &&
      data[STATE_LAYOUT_KEY] === undefined &&
      resolver !== undefined
    ) {
      data = await resolver.adoptLegacyStateLayout(data, agent.compiled);
    }
    ctx.set(SessionAgentKey, agent);
  }

  for (const [name, raw] of Object.entries(data)) {
    if (raw === undefined) continue;
    if (AGENT_FIELDS.has(name) || name === STATE_LAYOUT_KEY) continue;
    const key = resolveKey(name);
    if (key === undefined) {
      log.warn("dropping unknown context key during deserialization", { key: name });
      continue;
    }
    try {
      ctx.set(key, key.codec ? await key.codec.deserialize(raw, ctx) : raw);
    } catch (error) {
      logError(log, "failed to deserialize context key", error, { key: name });
      throw error;
    }
  }
  return ctx;
}

export class IncompatibleStateLayoutError extends Error {
  constructor(key?: string) {
    super(
      `Incompatible context state layout${key === undefined ? "" : ` for key "${key}"`}. This deployment cannot read the saved state. Continue this session on its original deployment or start a new session.`,
    );
    this.name = "IncompatibleStateLayoutError";
  }
}
