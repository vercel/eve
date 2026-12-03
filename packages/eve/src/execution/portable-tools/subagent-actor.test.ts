import { describe, expect, it } from "vitest";

import { createMemorySessionStorage } from "#execution/actors/session-storage.js";
import { storeActors } from "#execution/actors/store-actors.js";
import {
  activateSubagentActor,
  cancelSubagentActor,
  deliverSubagentCall,
  type SubagentSessionDriver,
} from "#execution/portable-tools/subagent-actor.js";

describe("internal persistent subagent actor", () => {
  it("starts a child session, reuses childSessionId for follow-ups/steers, and cancels cleanly", async () => {
    const actors = storeActors(createMemorySessionStorage());
    const events: string[] = [];
    const driver: SubagentSessionDriver = {
      async startChildSession(input) {
        events.push(`start:${input.subagentName}:${input.prompt}`);
        return { childSessionId: "child-1", output: `reply:${input.prompt}` };
      },
      async sendFollowUp(input) {
        events.push(
          `${input.steer ? "steer" : "follow-up"}:${input.childSessionId}:${input.prompt}`,
        );
        return { output: `reply:${input.prompt}` };
      },
      async cancelChildSession(childSessionId) {
        events.push(`cancel:${childSessionId}`);
      },
    };

    await deliverSubagentCall(actors, "sub-1", { callId: "c1", prompt: "hello" });
    let state = await activateSubagentActor({
      actors,
      actorId: "sub-1",
      subagentName: "researcher",
      driver,
    });
    expect(state.childSessionId).toBe("child-1");
    expect(state.lastOutput).toBe("reply:hello");

    await deliverSubagentCall(actors, "sub-1", { callId: "c2", prompt: "dig deeper" });
    await deliverSubagentCall(actors, "sub-1", {
      callId: "c3",
      prompt: "focus on pricing",
      steer: true,
    });
    state = await activateSubagentActor({
      actors,
      actorId: "sub-1",
      subagentName: "researcher",
      driver,
    });
    expect(state.lastOutput).toBe("reply:focus on pricing");

    await cancelSubagentActor(actors, "sub-1");
    state = await activateSubagentActor({
      actors,
      actorId: "sub-1",
      subagentName: "researcher",
      driver,
    });
    expect(state.status).toBe("cancelled");
    expect(events).toEqual([
      "start:researcher:hello",
      "follow-up:child-1:dig deeper",
      "steer:child-1:focus on pricing",
      "cancel:child-1",
    ]);
  });
});
