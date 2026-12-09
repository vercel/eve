import type { DynamicContext, DynamicSentinel } from "eve";
import { emptySessionView } from "eve/events";
import { defineDynamic, defineInstructions } from "eve/instructions";
import type { DynamicInstructionsResult } from "eve/instructions";
import { describe, expect, it, vi } from "vitest";

import { currentTimeInstructions, describeCurrentTime } from "./current-time";

const createJsonMemo = (): DynamicContext["memo"] => {
  const stored = new Map<string, string>();
  return async (key, fn) => {
    if (Array.isArray(key) && key.includes(undefined)) {
      throw new Error("Memo array keys cannot contain undefined.");
    }
    const cacheKey = JSON.stringify(key);
    let serialized = stored.get(cacheKey);
    if (serialized === undefined) {
      const value = await fn({
        abortSignal: new AbortController().signal,
        idempotencyKey: `memo:${cacheKey}`,
      });
      if (value instanceof Date) {
        throw new TypeError("Memo values must be plain JSON values.");
      }
      serialized = JSON.stringify(value);
      stored.set(cacheKey, serialized);
    }
    return JSON.parse(serialized);
  };
};

const dynamicContext = (
  memo: DynamicContext["memo"],
  turnId: string | null,
  now: Date
): DynamicContext => ({
  channel: { kind: "channel:eve", metadata: {} },
  getSandbox: () => {
    throw new Error("This test does not provide a sandbox.");
  },
  memo,
  messages: () => Promise.resolve([]),
  model: { id: "test-model" },
  now,
  session: {
    auth: { current: null, initiator: null },
    id: "session-1",
  },
  turn: turnId === null ? null : { id: turnId, input: [], status: "running" },
  view: emptySessionView(),
});

const probeFn = () => null;

const evaluateDynamic = async (
  sentinel: DynamicSentinel<DynamicInstructionsResult, DynamicContext>,
  ctx: DynamicContext
): Promise<DynamicInstructionsResult> => {
  const probe = defineDynamic(probeFn);
  const symbol = Object.getOwnPropertySymbols(probe).find(
    (entry) => Object.getOwnPropertyDescriptor(probe, entry)?.value === probeFn
  );
  if (!symbol) {
    throw new Error("Expected defineDynamic() to attach a resolver symbol.");
  }
  const descriptor = Object.getOwnPropertyDescriptor(sentinel, symbol);
  if (!descriptor) {
    throw new Error("Expected dynamic instructions to contain a resolver.");
  }
  return await descriptor.value(ctx);
};

describe(describeCurrentTime, () => {
  const now = new Date("2026-10-01T02:30:00.000Z");

  it("reports UTC and the local reporting time", () => {
    expect(describeCurrentTime(now, "America/Los_Angeles")).toBe(
      "Current date and time: 2026-10-01T02:30:00.000Z (UTC). Reporting time zone: America/Los_Angeles; local time there: 2026-09-30 19:30 (Wednesday)."
    );
  });

  it("works in UTC", () => {
    expect(describeCurrentTime(now, "UTC")).toContain(
      "local time there: 2026-10-01 02:30 (Thursday)."
    );
  });
});

describe(currentTimeInstructions, () => {
  it("returns branded user instructions after JSON memo round-trips and pins the turn-start timestamp", async () => {
    vi.stubEnv("ANALYST_TIMEZONE", "UTC");
    const sentinel = currentTimeInstructions();
    const memo = createJsonMemo();
    const preTurn = await evaluateDynamic(
      sentinel,
      dynamicContext(memo, null, new Date("2026-10-01T02:25:00.000Z"))
    );
    const first = await evaluateDynamic(
      sentinel,
      dynamicContext(memo, "turn_0", new Date("2026-10-01T02:30:00.000Z"))
    );
    const sameTurn = await evaluateDynamic(
      sentinel,
      dynamicContext(memo, "turn_0", new Date("2026-10-01T02:35:00.000Z"))
    );
    const nextTurn = await evaluateDynamic(
      sentinel,
      dynamicContext(memo, "turn_1", new Date("2026-10-01T02:40:00.000Z"))
    );

    const expectedFirst = defineInstructions({
      content:
        "Current date and time: 2026-10-01T02:30:00.000Z (UTC). Reporting time zone: UTC; local time there: 2026-10-01 02:30 (Thursday).",
      role: "user",
    });
    expect(preTurn).toEqual(
      defineInstructions({
        content:
          "Current date and time: 2026-10-01T02:25:00.000Z (UTC). Reporting time zone: UTC; local time there: 2026-10-01 02:25 (Thursday).",
        role: "user",
      })
    );
    expect(first).toEqual(expectedFirst);
    expect(sameTurn).toEqual(expectedFirst);
    expect(nextTurn).toEqual(
      defineInstructions({
        content:
          "Current date and time: 2026-10-01T02:40:00.000Z (UTC). Reporting time zone: UTC; local time there: 2026-10-01 02:40 (Thursday).",
        role: "user",
      })
    );
  });
});
