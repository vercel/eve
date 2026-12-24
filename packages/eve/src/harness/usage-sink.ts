import { createLogger } from "#context/logging.js";
import {
  type AlsContext,
  contextScopeValue,
  contextStorage,
  rootContextOf,
  withContextScopeValue,
} from "#context/container.js";
import { usageOf } from "#harness/facts.js";
import { recordUsage as recordUsageFact } from "#harness/session-machine/runs.js";
import { eveGlobal } from "#shared/eve-global.js";
import type { Usage } from "#protocol/session-events/envelope.js";
import type { Publish } from "#harness/session-machine/commit.js";

interface UsageSink {
  readonly publish: Publish;
  readonly pending: Promise<unknown>[];
}

interface UsageCallScope {
  readonly callId: string;
  readonly publish?: Publish;
}

const USAGE_CALL = Symbol.for("eve.usageCall");
const USAGE_IN_EFFECT = Symbol.for("eve.usageInEffect");

const sinks = eveGlobal("eve.harness.usageSinks", () => new WeakMap<AlsContext, UsageSink>());

const log = /*#__PURE__*/ createLogger("harness.usage-sink");

function activeSink(): UsageSink | undefined {
  const ctx = contextStorage.getStore();
  return ctx === undefined ? undefined : sinks.get(rootContextOf(ctx));
}

export async function withUsageSink<T>(
  ctx: AlsContext,
  publish: Publish,
  fn: () => Promise<T>,
): Promise<T> {
  const root = rootContextOf(ctx);
  const sink: UsageSink = { pending: [], publish };
  const previous = sinks.get(root);
  sinks.set(root, sink);
  let result: T;
  try {
    result = await fn();
  } finally {
    if (previous === undefined) sinks.delete(root);
    else sinks.set(root, previous);
  }
  await Promise.all(sink.pending);
  return result;
}

export function withUsageCall<T>(callId: string, fn: () => T, publish?: Publish): T {
  const sink = activeSink();
  if (sink === undefined) return fn();
  const scope: UsageCallScope =
    publish === undefined || publish === sink.publish ? { callId } : { callId, publish };
  return withContextScopeValue(USAGE_CALL, scope, fn);
}

export function withUsageInEffect<T>(fn: () => T): T {
  return activeSink() === undefined ? fn() : withContextScopeValue(USAGE_IN_EFFECT, true, fn);
}

export function hasActiveUsageSink(): boolean {
  return activeSink() !== undefined;
}

export async function recordUsage(
  usage: Partial<Usage>,
  options: { readonly kind?: "auxiliary" | "decision" } = {},
): Promise<void> {
  const sink = activeSink();
  if (sink === undefined) return;
  const inEffect = contextScopeValue<true>(USAGE_IN_EFFECT) === true;
  const callScope = inEffect ? undefined : contextScopeValue<UsageCallScope>(USAGE_CALL);
  const callId = callScope?.callId;
  const publish = callScope?.publish ?? sink.publish;
  const counted = usageOf(usage);
  const published = publish(
    recordUsageFact({ callId, kind: options.kind ?? "auxiliary", usage: counted }),
  );
  if (!inEffect) return await published;
  sink.pending.push(
    published.catch((error: unknown) => log.error("recording usage failed", { error })),
  );
}
