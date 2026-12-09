import { createLogger } from "#internal/logging.js";
import { contextScopeValue, withContextScopeValue } from "#context/container.js";
import { usageOf } from "#harness/facts.js";
import { recordUsage as recordUsageFact } from "#harness/session-machine/runs.js";
import type { Usage } from "#protocol/session-events/envelope.js";
import type { Publish } from "#harness/session-machine/commit.js";

interface UsageSink {
  readonly publish: Publish;
  readonly pending: Promise<unknown>[];
}

const SINK = Symbol.for("eve.usageSink");
const USAGE_CALL_ID = Symbol.for("eve.usageCallId");
const USAGE_IN_EFFECT = Symbol.for("eve.usageInEffect");

const log = createLogger("harness.usage-sink");

export async function withUsageSink<T>(publish: Publish, fn: () => Promise<T>): Promise<T> {
  const pending: Promise<unknown>[] = [];
  const result = await withContextScopeValue(SINK, { pending, publish } satisfies UsageSink, fn);
  await Promise.all(pending);
  return result;
}

export function withUsageCall<T>(callId: string, fn: () => T): T {
  return contextScopeValue<UsageSink>(SINK) === undefined
    ? fn()
    : withContextScopeValue(USAGE_CALL_ID, callId, fn);
}

export function withUsageInEffect<T>(fn: () => T): T {
  return contextScopeValue<UsageSink>(SINK) === undefined
    ? fn()
    : withContextScopeValue(USAGE_IN_EFFECT, true, fn);
}

export async function recordUsage(
  usage: Partial<Usage>,
  options: { readonly kind?: "auxiliary" | "decision" } = {},
): Promise<void> {
  const sink = contextScopeValue<UsageSink>(SINK);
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
