import { APPROVE_OPTION_ID, DENY_OPTION_ID } from "#shared/input.js";
import { usageSince } from "#shared/token-usage-math.js";
import { storedProjection } from "#harness/session-machine/view.js";
import type { InteractionRequest } from "#protocol/session-events/families/interaction.js";
import type { ResponseValue } from "#protocol/session-events/families/response.js";
import type { SessionProjection } from "#protocol/session-projection.js";
import type { HarnessSession } from "#harness/types.js";
import type { SessionUsageLimit } from "#shared/agent-definition.js";
import type { JsonObject } from "#shared/json.js";
import type { TokenUsage } from "#shared/token-usage.js";

export const DEFAULT_SESSION_USAGE_LIMIT: SessionUsageLimit = ({ window }) =>
  window.inputTokens - window.cacheReadTokens >= 40_000_000;

export interface LimitAsk {
  readonly interactionId: string;
  readonly request: InteractionRequest;
}

export function createSessionLimitContinuationRequest(input: {
  readonly sessionId: string;
  readonly turnSequence: number;
  readonly windowIndex: number;
}): LimitAsk {
  const { sessionId, turnSequence, windowIndex } = input;
  return {
    interactionId: `${sessionId}:${turnSequence}:limit:usage:${windowIndex}`,
    request: {
      allowFreeform: false,
      display: "confirmation",
      kind: "budget",
      options: [
        {
          description: "Start a new usage window",
          id: APPROVE_OPTION_ID,
          label: "Approve",
          style: "primary",
        },
        { description: "Stop now", id: DENY_OPTION_ID, label: "Stop", style: "danger" },
      ],
      prompt:
        "This session has hit its usage limit. This is a guardrail against defective " +
        "long-running sessions. If session activity looks fine, just approve to keep going.",
    },
  };
}

export function toJsonUsage(usage: TokenUsage): JsonObject {
  const { costUsd, ...tokens } = usage;
  return costUsd === undefined ? tokens : { ...tokens, costUsd };
}

export function isSessionLimitContinuationRequestId(requestId: string): boolean {
  return (
    /:limit:(?:usage|input|output):\d+$/u.test(requestId) ||
    /:limit:token-cost:\d+(?:\.\d+)?(?:e[+-]?\d+)?$/iu.test(requestId)
  );
}

export function limitDecision(answer: ResponseValue): { readonly granted: boolean } | undefined {
  if (answer.optionId === APPROVE_OPTION_ID) return { granted: true };
  if (answer.optionId === DENY_OPTION_ID) return { granted: false };
  return undefined;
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
  readonly limit: SessionUsageLimit;
  readonly session: Pick<HarnessSession, "sessionId" | "state">;
  readonly turnSequence: number;
  readonly usage: TokenUsage;
  readonly window?: SessionProjection["usageWindow"];
}): SessionUsageLimitCheck {
  const total = input.usage;
  const started = input.window ?? storedProjection(input.session.state).usageWindow;
  const window = usageSince(total, started?.start);
  if (
    (window.inputTokens === 0 && window.outputTokens === 0 && !window.costUsd) ||
    !input.limit({ total: { ...total }, window: { ...window } })
  )
    return { kind: "within" };
  if (input.canAsk)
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
