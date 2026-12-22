import { describe, expect, it, vi } from "vitest";

import { deriveRunFacts } from "#evals/runner/derive-run-facts.js";
import { emptySessionView, foldEvents } from "#protocol/session-projection/public-view.js";
import { combineDerivedFacts, executeTask } from "#evals/runner/execute-task.js";
import type { EveEvalSessionResult } from "#evals/types.js";
import type { SessionEvent, SessionStreamEvent } from "#protocol/session-event.js";

const turnId = "turn_0";

function spent(inputTokens: number, costUsd?: number): SessionEvent {
  const usage = { cacheReadTokens: 0, cacheWriteTokens: 0, inputTokens, outputTokens: 1 };
  return {
    data: { kind: "model", usage: costUsd === undefined ? usage : { ...usage, costUsd } },
    type: "usage.recorded",
  } as SessionEvent;
}

function handle(
  firstLine: number,
  events: readonly SessionEvent[],
  { at = "2026-10-10T00:00:00.000Z", sessionId = "session-1" } = {},
): EveEvalSessionResult {
  const stamped = events.map((event, index): SessionStreamEvent => ({
    ...event,
    meta: { at, endOfLine: true, position: { index: 0, line: firstLine + index } },
  }));
  return {
    view: foldEvents(emptySessionView(), stamped),
    derived: deriveRunFacts(stamped, { sessionId }),
    events: stamped,
    primary: true,
    sessionId,
    state: undefined,
    traceContexts: [],
  };
}

describe("combineDerivedFacts", () => {
  it("reads a held turn's handles as one stream: a resumed turn isn't parked", () => {
    const held = handle(0, [
      { data: { cause: { deliveryId: "d-1" }, follows: null, turnId }, type: "turn.started" },
      {
        data: {
          interactionId: "sign-in-1",
          request: { kind: "sign-in", prompt: "Sign in" },
          subject: { turnId },
        },
        scope: { turnId },
        type: "interaction.opened",
      },
      {
        data: { awaiting: [{ interactionId: "sign-in-1" }], turnId },
        scope: { turnId },
        type: "turn.paused",
      },
    ]);
    const resumed = handle(3, [
      {
        data: { interactionId: "sign-in-1", outcome: "accepted" },
        scope: { turnId },
        type: "interaction.settled",
      },
      { data: { outcome: "completed", turnId }, scope: { turnId }, type: "turn.settled" },
    ]);

    expect(held.derived.parked).toBe(true);
    expect(combineDerivedFacts([held, resumed]).parked).toBe(false);
    expect(combineDerivedFacts([held]).parked).toBe(true);
  });

  it("dedupes overlapping captures of the same session regardless of order or timestamps", () => {
    const fuller = handle(0, [spent(10, 0.25), spent(20, 0.5)], {
      at: "2026-10-10T00:00:02.000Z",
    });
    const earlier = handle(0, [spent(10, 0.25)], { at: "2026-10-10T00:00:01.000Z" });

    expect(combineDerivedFacts([fuller, earlier]).usage).toEqual({
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      costUsd: 0.75,
      inputTokens: 30,
      outputTokens: 2,
    });
    expect(combineDerivedFacts([earlier, fuller]).usage).toEqual({
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      costUsd: 0.75,
      inputTokens: 30,
      outputTokens: 2,
    });
  });

  it("sums usage across disjoint re-attached captures of the same session", () => {
    const initial = handle(0, [spent(10, 0.25)], {
      at: "2026-10-10T00:00:01.000Z",
    });
    const reattached = handle(1, [spent(20, 0.5)], {
      at: "2026-10-10T00:00:02.000Z",
    });

    expect(combineDerivedFacts([initial, reattached]).usage).toEqual({
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      costUsd: 0.75,
      inputTokens: 30,
      outputTokens: 2,
    });
  });

  it("does not double-count messages, reasoning blocks, or usage across overlapping replays", () => {
    const reasoningBlock: SessionEvent = {
      data: { kind: "reasoning", partId: "r-1", phase: "progress", value: "thinking" },
      type: "content.completed",
    };
    const firstReply: SessionEvent = {
      data: { kind: "text", partId: "m-1", phase: "reply", value: "first" },
      type: "content.completed",
    };
    const secondReply: SessionEvent = {
      data: { kind: "text", partId: "m-2", phase: "reply", value: "second" },
      type: "content.completed",
    };

    const firstCapture = handle(0, [reasoningBlock, firstReply, spent(10, 0.25)], {
      at: "2026-10-10T00:00:01.000Z",
    });
    const replayedCapture = handle(
      0,
      [reasoningBlock, firstReply, spent(10, 0.25), secondReply, spent(20, 0.5)],
      { at: "2026-10-10T00:00:02.000Z" },
    );

    const combined = combineDerivedFacts([firstCapture, replayedCapture]);
    expect(combined.messageCount).toBe(2);
    expect(combined.reasoningBlockCount).toBe(1);
    expect(combined.usage).toEqual({
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      costUsd: 0.75,
      inputTokens: 30,
      outputTokens: 2,
    });
  });

  it("excludes opened child sessions from aggregate usage", () => {
    const parent = handle(
      0,
      [
        {
          data: { sessionId: "child-1" },
          type: "child.opened",
        } as SessionEvent,
        spent(30, 0.75),
      ],
      { sessionId: "parent-1" },
    );
    const child = handle(0, [spent(10, 0.25)], { sessionId: "child-1" });

    expect(combineDerivedFacts([parent, child]).usage).toEqual({
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      costUsd: 0.75,
      inputTokens: 30,
      outputTokens: 1,
    });
  });

  it("reports tokens but no cost when a counted session reported no cost", () => {
    const priced = handle(0, [spent(5, 0.5)], { sessionId: "priced" });
    const unpriced = handle(0, [spent(7)], { sessionId: "unpriced" });

    const usage = combineDerivedFacts([priced, unpriced]).usage;
    expect(usage).toEqual({
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      inputTokens: 12,
      outputTokens: 2,
    });
    expect(usage !== undefined && "costUsd" in usage).toBe(false);
  });
});

describe("executeTask session cleanup", () => {
  it("ends eval-created sessions on normal completion and early failure while leaving attached sessions open", async () => {
    const ended: Array<{ readonly id: string; readonly reason?: string }> = [];
    const makeSession = (id: string) => ({
      end: vi.fn(async (opts?: { readonly reason?: string }) => {
        ended.push({ id, reason: opts?.reason });
      }),
      state: { sessionId: id },
    });
    const client = {
      sessions: {
        attach: vi.fn((id: string) => makeSession(id)),
        create: vi.fn(async () => ({ session: makeSession("created-1") })),
      },
    } as never;
    const target = {
      capabilities: {},
      url: "http://127.0.0.1:3000",
    } as never;

    const ok = await executeTask({
      client,
      evaluation: {
        id: "normal-finish",
        test: async (t: {
          session(): Promise<unknown>;
          target: { attach(id: string): unknown };
        }) => {
          await t.session();
          t.target.attach("external-1");
        },
      } as never,
      target,
    });
    expect(ok.error).toBeUndefined();
    expect(ended).toEqual([{ id: "created-1", reason: "Eval finished" }]);

    ended.length = 0;
    const failed = await executeTask({
      client,
      evaluation: {
        id: "early-failure",
        test: async (t: { session(): Promise<unknown> }) => {
          await t.session();
          throw new Error("assertion boom");
        },
      } as never,
      target,
    });
    expect(failed.error).toBe("assertion boom");
    expect(ended).toEqual([{ id: "created-1", reason: "Eval finished" }]);

    ended.length = 0;
    const timedOut = await executeTask({
      client,
      evaluation: {
        id: "timeout-cleans-attached",
        test: async (t: {
          session(): Promise<unknown>;
          target: { attach(id: string): unknown };
        }) => {
          await t.session();
          t.target.attach("external-1");
          await new Promise(() => {});
        },
      } as never,
      target,
      timeoutMs: 25,
    });
    expect(timedOut.error).toBeDefined();
    expect(ended).toEqual([
      { id: "created-1", reason: "Eval timed out" },
      { id: "external-1", reason: "Eval timed out" },
    ]);
  });
});
