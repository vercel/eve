import type { ModelMessage } from "ai";

import { resolveHitlHandlers } from "#execution/core/hitl-handlers.js";
import type { SessionStore, StepRuntime } from "#execution/core/step-session.js";
import { checkSessionUsageLimit, DEFAULT_SESSION_USAGE_LIMIT } from "#harness/hitl/index.js";
import { fail } from "#harness/session-machine/transitions.js";
import type { StepResult } from "#harness/types.js";
import type { Usage } from "#protocol/session-events/envelope.js";
import { addTokenUsage } from "#shared/token-usage-math.js";

export async function effectiveSessionUsage(
  runtime: StepRuntime,
  store: SessionStore,
): Promise<ReturnType<typeof store.view>["projection"]["view"]["usage"]["total"]> {
  const base = store.view().projection.view.usage.total;
  const extra = await runtime.config.externalUsage?.(store.session().sessionId);
  return extra === undefined ? base : addTokenUsage(base, extra);
}

type SessionUsageLimitResult = ReturnType<typeof checkSessionUsageLimit>;

async function checkBudget(
  runtime: StepRuntime,
  store: SessionStore,
): Promise<SessionUsageLimitResult> {
  const hitl = resolveHitlHandlers(runtime.config);
  return checkSessionUsageLimit({
    canAsk:
      hitl !== undefined &&
      runtime.emit !== undefined &&
      runtime.config.capabilities?.requestInput === true,
    limit: runtime.config.sessionUsageLimit ?? DEFAULT_SESSION_USAGE_LIMIT,
    session: store.session(),
    turnSequence: store.position().sequence,
    usage: await effectiveSessionUsage(runtime, store),
    window: store.view().projection.usageWindow,
  });
}

export async function sessionUsageLimitFailure(
  runtime: StepRuntime,
  store: SessionStore,
): Promise<Extract<SessionUsageLimitResult, { kind: "fail" }> | undefined> {
  const limit = await checkBudget(runtime, store);
  return limit.kind === "fail" ? limit : undefined;
}

export async function endOnSessionUsageLimit(
  store: SessionStore,
  limit: Exclude<SessionUsageLimitResult, { kind: "within" }>,
  usage?: Usage,
): Promise<StepResult> {
  await store.apply(
    fail(store.view(), {
      code: limit.kind === "fail" ? limit.code : "SESSION_USAGE_LIMIT_REACHED",
      details: limit.kind === "fail" ? limit.details : {},
      message: limit.kind === "fail" ? limit.message : "The session reached its usage limit.",
      terminal: true,
      ...(usage !== undefined && { usage }),
    }),
  );
  return { outcome: { kind: "ended", output: "" }, session: store.session() };
}

export async function enforceBudget(
  runtime: StepRuntime,
  store: SessionStore,
  messages: readonly ModelMessage[],
): Promise<StepResult | undefined> {
  const hitl = resolveHitlHandlers(runtime.config);
  const limit = await checkBudget(runtime, store);
  if (limit.kind === "within") return undefined;
  if (limit.kind === "ask" && hitl !== undefined) {
    return await hitl.requestBudgetContinuation(runtime, store, messages, limit.ask);
  }
  return await endOnSessionUsageLimit(store, limit);
}
