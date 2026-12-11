import { createLogger } from "#context/logging.js";
import { contextScopeValue, withContextScopeValue } from "#context/container.js";
import { usageOf } from "#harness/facts.js";
import { recordUsage as recordUsageFact } from "#harness/session-machine/runs.js";
import type { Usage } from "#protocol/session-events/envelope.js";
import type { Publish } from "#harness/session-machine/commit.js";

interface UsageSink {
  readonly publish: Publish;
  readonly pending: Promise<unknown>[];
}

interface UsageScope {
  readonly sink: UsageSink;
  readonly callId?: string;
  readonly inEffect?: true;
}

const USAGE_SCOPE: unique symbol = Symbol.for("eve.usageScope");

const log = createLogger("harness.usage-sink");

export async function withUsageSink<T>(publish: Publish, fn: () => Promise<T>): Promise<T> {
  const sink: UsageSink = { pending: [], publish };
  const result = await withContextScopeValue(USAGE_SCOPE, { sink } satisfies UsageScope, fn);
  await Promise.all(sink.pending);
  return result;
}

export function withUsageCall<T>(callId: string, fn: () => T): T {
  const scope = contextScopeValue<UsageScope>(USAGE_SCOPE);
  return scope === undefined ? fn() : withContextScopeValue(USAGE_SCOPE, { ...scope, callId }, fn);
}

export function withUsageInEffect<T>(fn: () => T): T {
  const scope = contextScopeValue<UsageScope>(USAGE_SCOPE);
  return scope === undefined
    ? fn()
    : withContextScopeValue(USAGE_SCOPE, { ...scope, inEffect: true }, fn);
}

export async function recordUsage(
  usage: Partial<Usage>,
  options: { readonly kind?: "auxiliary" | "decision" } = {},
): Promise<void> {
  const scope = contextScopeValue<UsageScope>(USAGE_SCOPE);
  if (scope === undefined) return;
  const { sink } = scope;
  const callId = scope.inEffect === true ? undefined : scope.callId;
  const counted = usageOf(usage);
  const published = sink.publish(
    recordUsageFact({ callId, kind: options.kind ?? "auxiliary", usage: counted }),
  );
  if (scope.inEffect !== true) return await published;
  sink.pending.push(
    published.catch((error: unknown) => log.error("recording usage failed", { error })),
  );
}
