import { describe, expect, it } from "vitest";
import {
  advanceProjection,
  foldEvents,
  saveProjection,
  SESSION_PROJECTION_STATE_KEY,
} from "#kernel/projection.js";
import { initialSessionProjection } from "#protocol/session-projection.js";

describe("kernel/projection", () => {
  it("folds session events synchronously and advances line position", () => {
    const initial = initialSessionProjection();
    const folded = foldEvents(
      initial,
      [
        {
          data: { runtime: { agentId: "agent", eveVersion: "1.0.0" } },
          scope: {},
          type: "session.started",
        },
        {
          data: { cause: { deliveryId: "del_1" }, follows: null, turnId: "turn_1" },
          scope: { turnId: "turn_1" },
          type: "turn.started",
        },
      ],
      "2026-01-01T00:00:00.000Z",
    );

    expect(folded.view.session.status).toBe("open");
    expect(folded.view.position).toBe(1);
    expect(folded.view.turns["turn_1"]?.status).toBe("running");
  });

  it("ignores stale line positions idempotently in advanceProjection", () => {
    const initial = initialSessionProjection();
    const folded = foldEvents(
      initial,
      [
        {
          data: { runtime: { agentId: "agent", eveVersion: "1.0.0" } },
          scope: {},
          type: "session.started",
        },
      ],
      "2026-01-01T00:00:00.000Z",
    );

    const replayed = advanceProjection(
      folded,
      { at: "2026-01-01T00:00:00.000Z", facts: [] },
      0,
      [],
    );
    expect(replayed).toBe(folded);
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
