import assert from "node:assert/strict";
import { test } from "node:test";
import { afterTurn, cancelled, initialLoop, MAX_NUDGES, scheduled, withStatus } from "./loop.ts";

const now = new Date("2026-12-09T12:00:00Z");

test("an active goal with a check-in ahead needs nothing", () => {
  const loop = scheduled(initialLoop, "s1", "2026-12-09T13:00:00Z");
  assert.equal(afterTurn(loop, now).kind, "ok");
});

test("an active goal whose check-in already fired is nudged, then given up on", () => {
  let loop = scheduled(initialLoop, "s1", "2026-12-09T11:00:00Z");
  for (let nudge = 1; nudge <= MAX_NUDGES; nudge++) {
    const result = afterTurn(loop, now);
    assert.equal(result.kind, "nudge");
    assert.equal(result.loop.nudges, nudge);
    loop = result.loop;
  }
  assert.equal(afterTurn(loop, now).kind, "give-up");
});

test("scheduling a check-in resets the nudges", () => {
  const nudged = afterTurn(initialLoop, now).loop;
  const loop = scheduled(nudged, "s2", "2026-12-09T12:15:00Z");
  assert.equal(loop.nudges, 0);
  assert.equal(afterTurn(loop, now).kind, "ok");
});

test("cancelling the pending check-in leaves none", () => {
  const loop = cancelled(scheduled(initialLoop, "s1", "2026-12-09T13:00:00Z"), "s1");
  assert.equal(loop.wake, undefined);
  assert.equal(afterTurn(loop, now).kind, "nudge");
});

test("cancelling another schedule keeps the pending check-in", () => {
  const loop = cancelled(scheduled(initialLoop, "s1", "2026-12-09T13:00:00Z"), "other");
  assert.equal(loop.wake?.id, "s1");
});

test("paused and done goals don't need a check-in", () => {
  assert.equal(afterTurn(withStatus(initialLoop, "paused"), now).kind, "ok");
  assert.equal(afterTurn(withStatus(initialLoop, "done"), now).kind, "ok");
});
