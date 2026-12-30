import {
  createSessionLimitContinuationRequest,
  type LimitAsk,
  toJsonUsage,
} from "#harness/hitl/budget-request.js";
import { isUsageReading, usageSince } from "#shared/token-usage-math.js";
import { storedProjection } from "#harness/session-machine/view.js";
import type { SessionProjection } from "#protocol/session-projection.js";
import type { HarnessSession } from "#harness/types.js";
import type {
  SessionUsageExceedPolicy,
  SessionUsageLimit,
  SessionUsageLimitSetting,
} from "#shared/agent-definition.js";
import type { JsonObject } from "#shared/json.js";
import type { TokenUsage } from "#shared/token-usage.js";

export const DEFAULT_SESSION_USAGE_LIMIT: SessionUsageLimit = ({ window }) =>
  window.inputTokens - window.cacheReadTokens >= 40_000_000;

export interface NormalizedSessionUsageLimit {
  readonly limit: SessionUsageLimit;
  readonly onExceed: SessionUsageExceedPolicy;
}

export function normalizeSessionUsageLimit(
  limit: SessionUsageLimitSetting,
): NormalizedSessionUsageLimit {
  if (typeof limit === "function") {
    return { limit, onExceed: "ask" };
  }
  return {
    limit: limit.limit,
    onExceed: limit.onExceed ?? "ask",
  };
}

export type SessionUsageLimitCheck =
  | { readonly kind: "within" }
  | { readonly kind: "ask"; readonly ask: LimitAsk }
  | {
      readonly kind: "fail";
      readonly code: string;
      readonly details: JsonObject;
      readonly message: string;
    };

export function checkSessionUsageLimit(input: {
  readonly canAsk: boolean;
  readonly limit: SessionUsageLimitSetting;
  readonly session: Pick<HarnessSession, "sessionId" | "state">;
  readonly turnSequence: number;
  readonly usage: TokenUsage;
  readonly window?: SessionProjection["usageWindow"];
}): SessionUsageLimitCheck {
  const { limit, onExceed } = normalizeSessionUsageLimit(input.limit);
  const total = input.usage;
  const started = input.window ?? storedProjection(input.session.state).usageWindow;
  const window = usageSince(total, started?.start);
  const readable = Object.values(window).every(
    (count) => count === undefined || isUsageReading(count),
  );
  if (
    readable &&
    ((window.inputTokens === 0 &&
      window.outputTokens === 0 &&
      !window.costUsd &&
      !window.marketCostUsd) ||
      !limit({ total: { ...total }, window: { ...window } }))
  )
    return { kind: "within" };
  if (input.canAsk && onExceed === "ask")
    return {
      kind: "ask",
      ask: createSessionLimitContinuationRequest({
        sessionId: input.session.sessionId,
        turnSequence: input.turnSequence,
        windowIndex: started?.index ?? 0,
      }),
    };
  return {
    kind: "fail",
    code: "SESSION_USAGE_LIMIT_REACHED",
    details: { total: toJsonUsage(total), window: toJsonUsage(window) },
    message: "The session reached its usage limit.",
  };
}
