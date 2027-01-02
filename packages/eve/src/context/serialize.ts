import {
  parseAgentSessionRuntimeOverrides,
  parseAnswerResponders,
  parseDynamicSubagentAgentConfig,
  parseSerializedSessionCallback,
  parseStubScope,
} from "#context/codecs.js";
import { type AlsContext, ContextContainer } from "#context/container.js";
import { SESSION_CALLBACK_CONTEXT_KEY_NAME, STUB_CONTEXT_KEY } from "#context/key-names.js";
import { resolveKey } from "#context/key.js";
import { createLogger, logError } from "#context/logging.js";

const log = createLogger("context.serialize");

const BUILTIN_CORE_KEY_DESERIALIZERS: ReadonlyMap<string, (value: unknown) => unknown> = new Map<
  string,
  (value: unknown) => unknown
>([
  [STUB_CONTEXT_KEY, parseStubScope],
  [SESSION_CALLBACK_CONTEXT_KEY_NAME, parseSerializedSessionCallback],
  ["eve.dynamicSubagentAgentConfig", parseDynamicSubagentAgentConfig],
  ["eve.agentSessionRuntimeOverrides", parseAgentSessionRuntimeOverrides],
  ["eve.answerResponders", parseAnswerResponders],
]);

export const STATE_LAYOUT_KEY = "eve.stateLayout";
export const STATE_LAYOUT_VERSION = 1;

export class IncompatibleStateLayoutError extends Error {
  constructor(key?: string) {
    super(
      `Incompatible context state layout${key === undefined ? "" : ` for key "${key}"`}. This deployment cannot read the saved state. Continue this session on its original deployment or start a new session.`,
    );
    this.name = "IncompatibleStateLayoutError";
  }
}

export function assertCompatibleStateLayout(
  data: Readonly<Record<string, unknown>>,
  options?: { readonly allowUnstampedMounts?: boolean },
): void {
  if (data[STATE_LAYOUT_KEY] !== undefined && data[STATE_LAYOUT_KEY] !== STATE_LAYOUT_VERSION) {
    throw new IncompatibleStateLayoutError();
  }
  if (
    options?.allowUnstampedMounts !== true &&
    data[STATE_LAYOUT_KEY] === undefined &&
    Object.keys(data).some((name) => data[name] !== undefined && name.startsWith("eve:mount."))
  ) {
    throw new IncompatibleStateLayoutError();
  }
}

export function serializeCoreEntries(
  ctx: AlsContext,
  skipKeys?: ReadonlySet<string>,
): Record<string, unknown> {
  const data: Record<string, unknown> = {};
  for (const [key, value] of ctx.entries()) {
    if (key.persistence === "virtual" || skipKeys?.has(key.name) === true) continue;
    try {
      data[key.name] = key.codec ? key.codec.serialize(value) : value;
    } catch (error) {
      logError(log, "failed to serialize context key", error, { key: key.name });
      throw error;
    }
  }
  if (Object.keys(data).some((name) => name.startsWith("eve:mount."))) {
    data[STATE_LAYOUT_KEY] = STATE_LAYOUT_VERSION;
  }
  return data;
}

export async function deserializeValidatedCoreEntries(
  data: Readonly<Record<string, unknown>>,
  initial?: ContextContainer,
  skipKeys?: ReadonlySet<string>,
): Promise<ContextContainer> {
  const ctx = initial ?? new ContextContainer();
  for (const [name, raw] of Object.entries(data)) {
    if (raw === undefined) continue;
    if (name === STATE_LAYOUT_KEY || skipKeys?.has(name) === true) continue;
    const key = resolveKey(name);
    if (key === undefined) {
      log.warn("dropping unknown context key during deserialization", { key: name });
      continue;
    }
    if (key.persistence === "virtual") {
      log.warn("dropping virtual context key during deserialization", { key: name });
      continue;
    }
    try {
      const builtinDeserialize = BUILTIN_CORE_KEY_DESERIALIZERS.get(key.name);
      const value = key.codec
        ? await key.codec.deserialize(raw, ctx)
        : builtinDeserialize
          ? builtinDeserialize(raw)
          : raw;
      ctx.set(key, value);
    } catch (error) {
      logError(log, "failed to deserialize context key", error, { key: name });
      throw error;
    }
  }
  return ctx;
}
