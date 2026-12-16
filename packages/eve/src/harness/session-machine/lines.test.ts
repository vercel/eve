import { describe, expect, it } from "vitest";

import { MAX_SESSION_LINE_BYTES } from "#protocol/session-events/envelope.js";
import { emptySessionView, foldLines } from "#protocol/session-projection/fold.js";
import type { SessionEvent } from "#protocol/session-event.js";

import { commitOf } from "./commit.js";
import { createLineCommitter } from "./lines.js";

const AT = "2026-12-16T00:00:00.000Z";

function seededView() {
  const view = emptySessionView();
  const scope = { runId: "run_0", turnId: "turn_0" };
  const initial: SessionEvent[] = [
    { data: {}, type: "session.started" },
    { data: { deliveryId: "d_0" }, type: "delivery.admitted" },
    {
      data: { cause: { deliveryId: "d_0" }, follows: null, turnId: "turn_0" },
      scope,
      type: "turn.started",
    },
    { data: { owner: { turnId: "turn_0" }, runId: "run_0" }, scope, type: "model.requested" },
    {
      data: {
        callId: "call_1",
        capability: { kind: "tool", name: "render" },
        input: { small: true },
        owner: { runId: "run_0" },
      },
      scope,
      type: "call.requested",
    },
  ];
  foldLines(view, [{ at: AT, facts: initial }], 0);
  return { scope, view };
}

describe("createLineCommitter", () => {
  it("withholds oversized call outputs and drops oversized progress lines while keeping positions contiguous", async () => {
    const { scope, view } = seededView();
    const committer = await createLineCommitter();
    const huge = "x".repeat(MAX_SESSION_LINE_BYTES + 1024);

    const dropped = committer.commit(
      view,
      {
        data: { delta: huge, kind: "text", partId: "part_1" },
        scope,
        type: "content.delta",
      },
      view.position,
      AT,
    );
    expect(dropped).toEqual([]);

    const committed = committer.commit(
      view,
      commitOf([
        {
          data: { callId: "call_1", outcome: "completed", output: huge },
          scope,
          type: "call.settled",
        },
      ]),
      view.position,
      AT,
    );

    expect(committed).toHaveLength(1);
    expect(committed[0]?.position).toBe(view.position);
    expect(committed[0]?.bytes.byteLength).toBeLessThanOrEqual(MAX_SESSION_LINE_BYTES);
    const line = committed[0]?.line;
    expect(line && "facts" in line ? line.facts[0] : undefined).toMatchObject({
      data: {
        callId: "call_1",
        outcome: "completed",
        outputRef: {
          mediaType: "application/json",
          size: Buffer.byteLength(JSON.stringify(huge)),
          withheld: true,
        },
      },
      type: "call.settled",
    });
  });
});
