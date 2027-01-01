import { describe, expect, it, vi } from "vitest";

import { createDefaultEvents } from "#channels/linear/defaults.js";
import { emptySessionView, foldLine } from "#protocol/session-projection/fold.js";
import { snapshotOf } from "#protocol/session-projection/session-view.js";
import type { SessionEvent } from "#protocol/session-event.js";

const results = vi.hoisted(() => [] as boolean[]);
vi.mock("#channels/linear/api.js", () => ({
  createLinearAgentActivity: vi.fn(async () => {
    const success = results.shift() ?? true;
    return { id: success ? "activity_1" : "", success };
  }),
}));

describe("Linear prompts Linear did not accept", () => {
  it("posts the prompt again at the next commit and marks it shown only once posted", async () => {
    const view = emptySessionView();
    const facts: SessionEvent[] = [
      { data: {}, type: "session.started" },
      { data: { deliveryId: "d_0" }, type: "delivery.admitted" },
      {
        data: { cause: { deliveryId: "d_0" }, follows: null, turnId: "turn_0" },
        type: "turn.started",
      },
      {
        data: {
          interactionId: "q_1",
          request: { kind: "approval", prompt: "Deploy?" },
          subject: { turnId: "turn_0" },
        },
        type: "interaction.opened",
      } as SessionEvent,
    ];
    foldLine(view, { at: "2026-01-01T00:00:00.000Z", facts }, 0);
    const channel = {
      state: { agentSessionId: "as_1" } as { shownPromptId?: string },
    };
    const committed = createDefaultEvents().committed as (
      line: unknown,
      ctx: unknown,
    ) => Promise<void>;
    const ctx = { channel, session: { auth: {} }, view: snapshotOf(view) };
    const { createLinearAgentActivity } = await import("#channels/linear/api.js");
    results.push(false, true);

    await committed(undefined, ctx);
    expect(createLinearAgentActivity).toHaveBeenCalledTimes(1);
    expect(channel.state.shownPromptId).toBeUndefined();

    await committed(undefined, ctx);
    expect(createLinearAgentActivity).toHaveBeenCalledTimes(2);
    expect(channel.state.shownPromptId).toBe("q_1");
  });
});
