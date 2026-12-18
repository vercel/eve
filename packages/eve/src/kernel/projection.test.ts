import { describe, expect, it } from "vitest";
import {
  advanceProjection,
  saveProjection,
  SESSION_PROJECTION_STATE_KEY,
} from "#kernel/projection.js";
import type { SessionEvent } from "#protocol/session-event.js";
import { initialSessionProjection } from "#protocol/session-projection.js";

const at = "2026-01-01T00:00:00.000Z";
const sessionStarted = {
  data: { runtime: { agentId: "agent", eveVersion: "1.0.0" } },
  scope: {},
  type: "session.started",
} satisfies SessionEvent;

describe("kernel/projection", () => {
  it("uses the line timestamp and advances the projection position", () => {
    const initial = initialSessionProjection();
    const facts: readonly SessionEvent[] = [
      sessionStarted,
      {
        data: { cause: { deliveryId: "del_1" }, follows: null, turnId: "turn_1" },
        scope: { turnId: "turn_1" },
        type: "turn.started",
      },
    ];
    const folded = advanceProjection(initial, { at, facts }, 0, facts);

    expect(folded.view.session).toMatchObject({ startedAt: at, status: "open" });
    expect(folded.view.position).toBe(1);
    expect(folded.view.turns["turn_1"]).toMatchObject({ startedAt: at, status: "running" });
  });

  it("ignores stale line positions idempotently in advanceProjection", () => {
    const facts = [sessionStarted];
    const line = { at, facts };
    const folded = advanceProjection(initialSessionProjection(), line, 0, facts);

    expect(advanceProjection(folded, line, 0, facts)).toBe(folded);
  });

  it("writes the projection under SESSION_PROJECTION_STATE_KEY", () => {
    const projection = initialSessionProjection();
    const saved = saveProjection({ id: "s1", state: { existing: true } }, projection);
    expect(saved.state).toEqual({
      existing: true,
      [SESSION_PROJECTION_STATE_KEY]: projection,
    });
  });
});
