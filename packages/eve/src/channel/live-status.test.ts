import { describe, expect, it } from "vitest";
import {
  heldWithin,
  LiveTurnStatus,
  STATUS_HOLD_MS,
  WRITING_REPLY_MIN_CHARS,
  WRITING_STATUS,
} from "#channel/live-status.js";

function setup(maxLength = 50) {
  const clock = { ms: 1_000_000 };
  const live = new LiveTurnStatus({ maxLength, now: () => clock.ms });
  const reason = (delta: string, runId = "run-1", partId = "r1") =>
    live.delta({ partId, kind: "reasoning", delta }, runId)?.status;
  return { clock, live, reason };
}

describe("LiveTurnStatus", () => {
  it("shows the latest bold heading from reasoning deltas", () => {
    const { reason } = setup();
    expect(reason("**Reading the config**\nLooking")).toBe("Reading the config");
  });

  it("shows a prose sentence of at least 12 characters", () => {
    const { reason } = setup();
    expect(reason("Short. I will check the deploy logs now. Then")).toBe(
      "I will check the deploy logs now.",
    );
  });

  it("holds reasoning status changes for 3 seconds", () => {
    const { clock, live, reason } = setup();
    expect(reason("**First step**\n")).toBe("First step");
    clock.ms += STATUS_HOLD_MS - 1;
    expect(
      live.delta({ partId: "r1", delta: "**Second step**\n" }, "run-1")?.status,
    ).toBeUndefined();
    clock.ms += 1;
    expect(live.delta({ partId: "r1", delta: " " }, "run-1")?.status).toBe("Second step");
  });

  it("treats a backwards clock as no longer held", () => {
    expect(heldWithin(2_000, 1_000)).toBe(false);
    expect(heldWithin(null, 1_000)).toBe(false);
  });

  it("shows the writing status once 280 reply characters streamed", () => {
    const { live } = setup();
    const text = (delta: string) => live.delta({ partId: "t1", kind: "text", delta }, "run-1");
    expect(text("a".repeat(WRITING_REPLY_MIN_CHARS - 1))).toMatchObject({
      startedReply: true,
      status: undefined,
    });
    expect(text("b")).toMatchObject({ startedReply: false, status: WRITING_STATUS });
    expect(text("c")?.status).toBeUndefined();
    expect(live.replyChars).toBe(WRITING_REPLY_MIN_CHARS + 1);
  });

  it("resolves later deltas by part id and ignores unknown parts", () => {
    const { live, reason } = setup();
    reason("**Plan**\n");
    expect(live.delta({ partId: "r1", delta: "x" }, undefined)?.kind).toBe("reasoning");
    expect(live.delta({ partId: "other", delta: "x" }, undefined)).toBeUndefined();
  });

  it("resets the buffers when the run changes or reset is called", () => {
    const { clock, live, reason } = setup();
    reason("**Old run heading**\n");
    live.delta({ partId: "t1", kind: "text", delta: "a".repeat(100) }, "run-1");
    clock.ms += 1;
    expect(reason("no heading yet", "run-2")).toBeUndefined();
    expect(live.runId).toBe("run-2");
    expect(live.replyChars).toBe(0);
    expect(live.delta({ partId: "r1", delta: "x" }, undefined)?.kind).toBe("reasoning");
    live.reset();
    expect(live.runId).toBeUndefined();
    expect(live.delta({ partId: "r1", delta: "x" }, undefined)).toBeUndefined();
  });

  it("replaces the buffer with the completed reasoning and clears it", () => {
    const { clock, live, reason } = setup();
    reason("**Streaming heading**\n");
    clock.ms += STATUS_HOLD_MS;
    expect(live.reasoningCompleted("run-1", "I have the full answer now.")).toBe(
      "I have the full answer now.",
    );
    clock.ms += STATUS_HOLD_MS;
    expect(live.reasoningCompleted("run-1", "")).toBeUndefined();
  });

  it("ignores completed reasoning for another run or a non-string value", () => {
    const { live, reason } = setup();
    reason("x");
    expect(live.reasoningCompleted("run-2", "A full sentence here.")).toBeUndefined();
    expect(live.reasoningCompleted("run-1", 3)).toBeUndefined();
  });

  it("skips a status the surface already shows", () => {
    const { live } = setup();
    const result = live.delta({ partId: "r1", kind: "reasoning", delta: "**Same**\n" }, "run-1", {
      alreadyShown: (status) => status === "Same",
    });
    expect(result?.status).toBeUndefined();
  });

  it("waits for an unfinished sentence to reach maxLength, like Slack's 50", () => {
    const unfinished = "I am still working through the plan";
    expect(setup(50).reason(unfinished)).toBeUndefined();
    expect(setup(20).reason(unfinished)).toBe(unfinished);
  });
});
