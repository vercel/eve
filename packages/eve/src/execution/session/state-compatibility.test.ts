import { describe, expect, it } from "vitest";

import { isSessionStateIdleForHandoff } from "#hosts/workflow/session/handoff-state.js";
import { createTestSessionState } from "#testing/session-state.js";
import {
  positionState,
  withOpenTurn,
  withPublished,
  withQueuedInput,
} from "#testing/session-machine.js";
import type { HarnessSession } from "#harness/types.js";

function checkpoint(session: Pick<HarnessSession, "state">) {
  const value = createTestSessionState();
  return {
    serializedContext: {},
    sessionState: {
      ...value,
      snapshot: { session: { ...value.snapshot.session, state: session.state } },
    },
  };
}

function betweenTurns(): Pick<HarnessSession, "state"> {
  return {
    state: { ...positionState({ sequence: 1, turnId: "" }), authored: { values: [null, false] } },
  };
}

describe("handoff state inspection", () => {
  it("accepts a session between turns with opaque authored state", () => {
    expect(isSessionStateIdleForHandoff(checkpoint(betweenTurns()))).toBe(true);
  });

  it("refuses an open turn", () => {
    const open = { state: positionState({ sequence: 0, stepIndex: 0, turnId: "turn_0" }) };
    expect(isSessionStateIdleForHandoff(checkpoint(open))).toBe(false);
  });

  it.each([{ signIns: false }, { relays: { request: {} } }, { relays: null }, [], "corrupt"])(
    "refuses retained or malformed requests (%#)",
    (requests) => {
      const state = { ...betweenTurns().state, "eve.runtime.hitl.requests": requests };
      expect(isSessionStateIdleForHandoff(checkpoint({ state }))).toBe(false);
    },
  );

  it("refuses a projected proxy request between turns without a retained relay", () => {
    const { session } = checkpoint(betweenTurns()).sessionState.snapshot;
    const opened = withOpenTurn(
      { ...session, compaction: {}, history: [] },
      { sequence: 1, turnId: "turn_1" },
    );
    const between = withPublished(opened, [
      {
        type: "call.requested",
        data: {
          callId: "call_child",
          capability: { kind: "agent", name: "helper" },
          owner: { turnId: "turn_1" },
        },
      },
      {
        type: "task.started",
        data: {
          kind: "agent",
          name: "helper",
          startedBy: { callId: "call_child" },
          taskId: "task_child",
        },
      },
      { type: "call.started", data: { callId: "call_child", taskId: "task_child" } },
      { type: "turn.settled", data: { outcome: "completed", turnId: "turn_1" } },
    ]);
    expect(isSessionStateIdleForHandoff(checkpoint(between))).toBe(true);

    const pending = withPublished(between, [
      {
        type: "interaction.opened",
        data: {
          interactionId: "i_proxy",
          origin: { interactionId: "i_child", sessionId: "child" },
          request: { kind: "question", prompt: "Which repository?" },
          subject: { callId: "call_child" },
        },
      },
    ]);

    expect(isSessionStateIdleForHandoff(checkpoint(pending))).toBe(false);
  });

  it("rejects corrupt turn state before a retained-request shortcut", () => {
    const state = {
      ...betweenTurns().state,
      "eve.runtime.hitl.requests": { signIns: [] },
      "eve.harness.turnState": "corrupt",
    };
    expect(() => isSessionStateIdleForHandoff(checkpoint({ state }))).toThrow(
      "pre-v20 turn shape without batches",
    );
  });

  it("refuses input the session holds until it can run", () => {
    const queued = withQueuedInput(betweenTurns(), { message: "Alice asks for a summary." });
    expect(isSessionStateIdleForHandoff(checkpoint(queued))).toBe(false);
  });
});
