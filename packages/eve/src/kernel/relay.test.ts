import { describe, expect, it } from "vitest";

import { resolveRelaySubjectCallId } from "#kernel/relay.js";
import { emptySessionView } from "#protocol/session-projection/fold.js";
import type {
  CallRow,
  ChildRow,
  SessionView,
  TaskRow,
} from "#protocol/session-projection/tables.js";

const AT = "2026-01-01T00:00:00.000Z";

function callRow(overrides: Partial<CallRow> & Pick<CallRow, "callId" | "status">): CallRow {
  return {
    capability: { kind: "agent", name: "helper" },
    introducedAt: 1,
    owner: { runId: "run_0" },
    startedAt: AT,
    ...overrides,
  };
}

function taskRow(
  overrides: Partial<TaskRow> & Pick<TaskRow, "taskId" | "startedBy" | "status">,
): TaskRow {
  return {
    introducedAt: 2,
    kind: "agent",
    name: "helper",
    startedAt: AT,
    ...overrides,
  };
}

function childRow(overrides: Partial<ChildRow> & Pick<ChildRow, "sessionId" | "owner">): ChildRow {
  return {
    introducedAt: 2,
    name: "helper",
    startedAt: AT,
    stream: `/s/${overrides.sessionId}`,
    ...overrides,
  };
}

function tables(overrides: Partial<SessionView>): SessionView {
  return { ...emptySessionView(), ...overrides };
}

describe("resolveRelaySubjectCallId", () => {
  it("returns the payload callId when that call is still running", () => {
    const view = tables({
      calls: { call_one: callRow({ callId: "call_one", status: "running" }) },
    });
    expect(resolveRelaySubjectCallId(view, { callId: "call_one", childSessionId: "child-1" })).toBe(
      "call_one",
    );
  });

  it("rebinds a stale callId to the newer call that resumed the child in a later turn (#7247)", () => {
    const view = tables({
      calls: {
        call_two: callRow({
          callId: "call_two",
          introducedAt: 10,
          owner: { runId: "run_1" },
          status: "running",
          taskId: "task-1",
        }),
      },
      children: {
        "child-1": childRow({
          deliveries: [{ callId: "call_two", deliveryId: "del_2" }],
          owner: { taskId: "task-1" },
          sessionId: "child-1",
        }),
      },
      tasks: {
        "task-1": taskRow({
          startedBy: { callId: "call_one" },
          status: "running",
          taskId: "task-1",
        }),
      },
    });

    expect(resolveRelaySubjectCallId(view, { callId: "call_one", childSessionId: "child-1" })).toBe(
      "call_two",
    );
  });

  it("rebinds via taskId even when child.deliveries is absent", () => {
    const view = tables({
      calls: {
        call_one: callRow({
          callId: "call_one",
          introducedAt: 1,
          status: "settled",
          taskId: "task-1",
        }),
        call_two: callRow({
          callId: "call_two",
          introducedAt: 10,
          owner: { runId: "run_1" },
          status: "settled",
          taskId: "task-1",
        }),
      },
      tasks: {
        "task-1": taskRow({
          startedBy: { callId: "call_one" },
          status: "running",
          taskId: "task-1",
        }),
      },
    });

    expect(resolveRelaySubjectCallId(view, { callId: "call_one", childSessionId: "child-1" })).toBe(
      "call_two",
    );
  });

  it("returns undefined once the call is settled and no task is running", () => {
    const view = tables({
      calls: { call_one: callRow({ callId: "call_one", status: "settled" }) },
    });
    expect(
      resolveRelaySubjectCallId(view, { callId: "call_one", childSessionId: "child-1" }),
    ).toBeUndefined();
  });
});
