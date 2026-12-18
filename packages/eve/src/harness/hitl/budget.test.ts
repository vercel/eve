import { describe, expect, it, vi } from "vitest";
import {
  checkSessionUsageLimit,
  DEFAULT_SESSION_USAGE_LIMIT,
  normalizeSessionUsageLimit,
} from "#harness/hitl/budget.js";
import { NO_USAGE } from "#harness/session-usage.js";
import type { HarnessSession } from "#harness/types.js";
import type { SessionUsageLimit } from "#shared/agent-definition.js";
import { acceptSessionBudget, withSessionUsage } from "#testing/session-usage.js";

const session = { sessionId: "alice", state: {} } as HarnessSession;

describe("session usage policy", () => {
  it("counts new input and cache writes, but not cache reads, by default", () => {
    const input = { canAsk: true, session, turnSequence: 0, limit: DEFAULT_SESSION_USAGE_LIMIT };
    expect(
      checkSessionUsageLimit({
        ...input,
        usage: { ...NO_USAGE, inputTokens: 80_000_000, cacheReadTokens: 40_000_001 },
      }).kind,
    ).toBe("within");
    expect(
      checkSessionUsageLimit({
        ...input,
        usage: {
          ...NO_USAGE,
          inputTokens: 80_000_000,
          cacheReadTokens: 40_000_000,
          cacheWriteTokens: 5_000_000,
        },
      }).kind,
    ).toBe("ask");
  });

  it("does not call authored code for an empty window", () => {
    const limit = vi.fn(() => true);
    expect(
      checkSessionUsageLimit({ canAsk: true, session, turnSequence: 0, limit, usage: NO_USAGE })
        .kind,
    ).toBe("within");
    expect(limit).not.toHaveBeenCalled();
  });

  it.each([true, false])(
    "passes lifetime and window usage to the authored policy (can ask: %s)",
    (canAsk) => {
      const prior = { ...NO_USAGE, inputTokens: 35, costUsd: 0.25 };
      const current = { ...NO_USAGE, inputTokens: 45, costUsd: 0.5 };
      const reset = acceptSessionBudget(withSessionUsage(session, prior));
      const limit = vi.fn<SessionUsageLimit>(
        ({ window }) => (window.costUsd ?? 0) >= 0.25,
      );
      const result = checkSessionUsageLimit({
        canAsk,
        session: reset,
        turnSequence: 1,
        limit,
        usage: current,
      });
      expect(limit).toHaveBeenCalledWith({
        total: current,
        window: { ...NO_USAGE, inputTokens: 10, costUsd: 0.25 },
      });
      expect(result.kind).toBe(canAsk ? "ask" : "fail");
      if (result.kind === "fail")
        expect(result).toMatchObject({
          code: "SESSION_USAGE_LIMIT_REACHED",
          details: { total: current },
        });
      if (result.kind === "ask") expect(result.ask.interactionId).toBe("alice:1:limit:usage:1");
    },
  );

  it("does not let a JavaScript policy mutate committed usage or failure details", () => {
    const usage = { ...NO_USAGE, inputTokens: 10 };
    const result = checkSessionUsageLimit({
      canAsk: false,
      session,
      turnSequence: 0,
      usage,
      limit: ({ total, window }) => {
        Object.assign(total, { inputTokens: 0 });
        Object.assign(window, { outputTokens: 99 });
        return true;
      },
    });
    expect(usage).toEqual({ ...NO_USAGE, inputTokens: 10 });
    expect(result).toMatchObject({
      kind: "fail",
      details: {
        total: { inputTokens: 10, outputTokens: 0 },
        window: { inputTokens: 10, outputTokens: 0 },
      },
    });
  });

  it("allows an authored uncapped policy", () => {
    expect(
      checkSessionUsageLimit({
        canAsk: false,
        session,
        turnSequence: 0,
        limit: () => false,
        usage: { ...NO_USAGE, inputTokens: 100_000_000 },
      }).kind,
    ).toBe("within");
  });

  it("normalizes bare predicates and config objects with an ask default", () => {
    const predicate: SessionUsageLimit = ({ window }) => window.inputTokens >= 100;
    expect(normalizeSessionUsageLimit(predicate)).toEqual({
      limit: predicate,
      onExceed: "ask",
    });
    expect(normalizeSessionUsageLimit({ limit: predicate })).toEqual({
      limit: predicate,
      onExceed: "ask",
    });
    expect(normalizeSessionUsageLimit({ limit: predicate, onExceed: "ask" })).toEqual({
      limit: predicate,
      onExceed: "ask",
    });
    expect(normalizeSessionUsageLimit({ limit: predicate, onExceed: "fail" })).toEqual({
      limit: predicate,
      onExceed: "fail",
    });
  });

  it("parks when using config form with omitted or ask onExceed", () => {
    const usage = { ...NO_USAGE, inputTokens: 50 };
    const predicate: SessionUsageLimit = ({ total }) => total.inputTokens >= 10;
    for (const limit of [{ limit: predicate }, { limit: predicate, onExceed: "ask" as const }]) {
      const result = checkSessionUsageLimit({
        canAsk: true,
        limit,
        session,
        turnSequence: 2,
        usage,
      });
      expect(result.kind).toBe("ask");
      if (result.kind === "ask") expect(result.ask.interactionId).toBe("alice:2:limit:usage:0");
    }
  });

  it("fails immediately without asking when onExceed is fail, even when canAsk is true", () => {
    const usage = { ...NO_USAGE, inputTokens: 50 };
    const result = checkSessionUsageLimit({
      canAsk: true,
      limit: { limit: ({ total }) => total.inputTokens >= 10, onExceed: "fail" },
      session,
      turnSequence: 0,
      usage,
    });
    expect(result).toEqual({
      code: "SESSION_USAGE_LIMIT_REACHED",
      details: { total: usage, window: usage },
      kind: "fail",
      message: "The session reached its usage limit.",
    });
  });

  it("still stays within budget for an empty window and fails closed on unreadable spend when onExceed is fail", () => {
    const predicate = vi.fn<SessionUsageLimit>(() => true);
    expect(
      checkSessionUsageLimit({
        canAsk: true,
        limit: { limit: predicate, onExceed: "fail" },
        session,
        turnSequence: 0,
        usage: NO_USAGE,
      }).kind,
    ).toBe("within");
    expect(predicate).not.toHaveBeenCalled();

    const unreadable = checkSessionUsageLimit({
      canAsk: true,
      limit: { limit: () => false, onExceed: "fail" },
      session,
      turnSequence: 0,
      usage: { ...NO_USAGE, inputTokens: Number.NaN },
    });
    expect(unreadable.kind).toBe("fail");
  });
});
