import { createLogger } from "#context/logging.js";
import {
  type AlsContext,
  contextScopeValue,
  contextStorage,
  withContextScopeValue,
} from "#context/container.js";
import { usageOf } from "#harness/facts.js";
import { recordUsage as recordUsageFact } from "#harness/session-machine/runs.js";
import type { Usage } from "#protocol/session-events/envelope.js";
import type { Publish } from "#harness/session-machine/commit.js";

interface UsageSink {
  readonly publish: Publish;
  readonly pending: Promise<unknown>[];
}

const USAGE_CALL_ID = Symbol.for("eve.usageCallId");
const USAGE_IN_EFFECT = Symbol.for("eve.usageInEffect");

const sinks = new WeakMap<AlsContext, UsageSink>();

const log = createLogger("harness.usage-sink");

function activeSink(): UsageSink | undefined {
  const ctx = contextStorage.getStore();
  return ctx === undefined ? undefined : sinks.get(ctx);
}

export async function withUsageSink<T>(
  ctx: AlsContext,
  publish: Publish,
  fn: () => Promise<T>,
): Promise<T> {
  const sink: UsageSink = { pending: [], publish };
  const previous = sinks.get(ctx);
  sinks.set(ctx, sink);
  let result: T;
  try {
    result = await fn();
  } finally {
    if (previous === undefined) sinks.delete(ctx);
    else sinks.set(ctx, previous);
  }
  await Promise.all(sink.pending);
  return result;
}

export function withUsageCall<T>(callId: string, fn: () => T): T {
  return activeSink() === undefined ? fn() : withContextScopeValue(USAGE_CALL_ID, callId, fn);
}

export function withUsageInEffect<T>(fn: () => T): T {
  return activeSink() === undefined ? fn() : withContextScopeValue(USAGE_IN_EFFECT, true, fn);
}

export async function recordUsage(
  usage: Partial<Usage>,
  options: { readonly kind?: "auxiliary" | "decision" } = {},
): Promise<void> {
  const sink = activeSink();
  if (sink === undefined) return;
  const inEffect = contextScopeValue<true>(USAGE_IN_EFFECT) === true;
  const callId = inEffect ? undefined : contextScopeValue<string>(USAGE_CALL_ID);
  const counted = usageOf(usage);
  const published = sink.publish(
    recordUsageFact({ callId, kind: options.kind ?? "auxiliary", usage: counted }),
  );
  if (!inEffect) return await published;
  sink.pending.push(
    published.catch((error: unknown) => log.error("recording usage failed", { error })),
  );
}
