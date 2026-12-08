import { describe, expect, it } from "vitest";
import { createTask, tasksAwaitingPerson } from "#execution/tasks/table.js";
import { emptySessionView } from "#protocol/session-projection/fold.js";
import type { SessionView } from "#protocol/session-projection/tables.js";

const T0 = "2026-01-01T00:00:00.000Z";

function baseView(overrides: Partial<SessionView> = {}): SessionView {
  return {
    ...emptySessionView(),
    calls: {
      call_agent_a: {
        callId: "call_agent_a",
        capability: { kind: "agent", name: "researcher" },
        introducedAt: 1,
        owner: { turnId: "turn_0" },
        startedAt: T0,
        status: "running",
        taskId: "task_a",
      },
      call_agent_b: {
        callId: "call_agent_b",
        capability: { kind: "agent", name: "worker" },
        introducedAt: 2,
        owner: { turnId: "turn_0" },
        startedAt: T0,
        status: "running",
        taskId: "task_b",
      },
      call_tool: {
        callId: "call_tool",
        capability: { kind: "tool", name: "deploy_task" },
        introducedAt: 3,
        owner: { turnId: "turn_0" },
        startedAt: T0,
        status: "running",
        taskId: "task_tool",
      },
    },
    tasks: {
      task_a: {
        introducedAt: 1,
        kind: "agent",
        name: "researcher",
        startedAt: T0,
        startedBy: { callId: "call_agent_a" },
        status: "running",
        taskId: "task_a",
      },
      task_b: {
        introducedAt: 2,
        kind: "agent",
        name: "worker",
        startedAt: T0,
        startedBy: { callId: "call_agent_b" },
        status: "running",
        taskId: "task_b",
      },
      task_tool: {
        introducedAt: 3,
        kind: "tool",
        name: "deploy_task",
        startedAt: T0,
        startedBy: { callId: "call_tool" },
        status: "running",
        taskId: "task_tool",
      },
    },
    ...overrides,
  };
}

function workingTable() {
  const table = { tasks: [] as readonly [] };
  const a = createTask(table, {
    callId: "call_agent_a",
    kind: "agent",
    name: "researcher",
    resumable: true,
    turnId: "turn_0",
  });
  const b = createTask(a.table, {
    callId: "call_agent_b",
    kind: "agent",
    name: "worker",
    resumable: true,
    turnId: "turn_0",
  });
  const tool = createTask(b.table, {
    callId: "call_tool",
    kind: "tool",
    name: "deploy_task",
    resumable: false,
    turnId: "turn_0",
  });
  const idMap = new Map([
    [a.taskId, "task_a"],
    [b.taskId, "task_b"],
    [tool.taskId, "task_tool"],
  ]);
  return {
    tasks: tool.table.tasks.map((record) => ({
      ...record,
      id: idMap.get(record.id) ?? record.id,
    })),
  };
}

describe("tasksAwaitingPerson", () => {
  it("selects only working agent tasks with an unanswered open interaction", () => {
    const view = baseView({
      interactions: {
        int_agent_a: {
          interactionId: "int_agent_a",
          introducedAt: 4,
          request: { kind: "approval", prompt: "Approve?" },
          startedAt: T0,
          status: "open",
          subject: { callId: "call_agent_a" },
        },
        int_tool: {
          interactionId: "int_tool",
          introducedAt: 5,
          request: { kind: "question", prompt: "Continue?" },
          startedAt: T0,
          status: "open",
          subject: { callId: "call_tool" },
        },
      },
    });
    expect(tasksAwaitingPerson(view, workingTable()).map((task) => task.id)).toEqual(["task_a"]);
  });

  it("includes agent tasks waiting on relayed sign-in or question prompts", () => {
    const view = baseView({
      interactions: {
        int_sign_in: {
          interactionId: "int_sign_in",
          introducedAt: 4,
          request: { kind: "sign-in", prompt: "Sign in to Linear" },
          startedAt: T0,
          status: "open",
          subject: { taskId: "task_a" },
        },
        int_question: {
          interactionId: "int_question",
          introducedAt: 5,
          request: { kind: "question", prompt: "Which region?" },
          startedAt: T0,
          status: "open",
          subject: { callId: "call_agent_b" },
        },
      },
    });
    expect(tasksAwaitingPerson(view, workingTable()).map((task) => task.id)).toEqual([
      "task_a",
      "task_b",
    ]);
  });

  it("excludes tasks whose open interaction already has an unsettled submitted or admitted response", () => {
    const view = baseView({
      interactions: {
        int_submitted: {
          interactionId: "int_submitted",
          introducedAt: 4,
          request: { kind: "approval", prompt: "Approve A?" },
          startedAt: T0,
          status: "open",
          subject: { callId: "call_agent_a" },
        },
        int_admitted: {
          interactionId: "int_admitted",
          introducedAt: 5,
          request: { kind: "approval", prompt: "Approve B?" },
          startedAt: T0,
          status: "open",
          subject: { callId: "call_agent_b" },
        },
      },
      responses: {
        resp_submitted: {
          deliveryId: "d1",
          interactionId: "int_submitted",
          introducedAt: 6,
          responseId: "resp_submitted",
          startedAt: T0,
          status: "submitted",
        },
        resp_admitted: {
          deliveryId: "d2",
          interactionId: "int_admitted",
          introducedAt: 7,
          responseId: "resp_admitted",
          startedAt: T0,
          status: "admitted",
        },
      },
    });
    expect(tasksAwaitingPerson(view, workingTable())).toEqual([]);
  });

  it("still selects a task when an earlier response was settled as refused", () => {
    const view = baseView({
      interactions: {
        int_a: {
          interactionId: "int_a",
          introducedAt: 4,
          request: { kind: "approval", prompt: "Approve A?" },
          startedAt: T0,
          status: "open",
          subject: { callId: "call_agent_a" },
        },
      },
      responses: {
        resp_refused: {
          deliveryId: "d1",
          interactionId: "int_a",
          introducedAt: 5,
          outcome: "refused",
          responseId: "resp_refused",
          startedAt: T0,
          status: "settled",
        },
      },
    });
    expect(tasksAwaitingPerson(view, workingTable()).map((task) => task.id)).toEqual(["task_a"]);
  });

  it("excludes child sign-ins waiting on an open parent sign-in card", () => {
    const view = baseView({
      interactions: {
        int_parent_sign_in: {
          interactionId: "int_parent_sign_in",
          introducedAt: 4,
          request: { kind: "sign-in", prompt: "Sign in to Weather" },
          startedAt: T0,
          status: "open",
          subject: { turnId: "turn_0" },
        },
        int_child_waits_on_parent: {
          interactionId: "int_child_waits_on_parent",
          introducedAt: 5,
          request: {
            kind: "sign-in",
            prompt: "Sign in to Weather",
            signIn: { name: "weather", waitsOn: "int_parent_sign_in" },
          },
          startedAt: T0,
          status: "open",
          subject: { taskId: "task_a" },
        },
        int_child_own_sign_in: {
          interactionId: "int_child_own_sign_in",
          introducedAt: 6,
          request: { kind: "sign-in", prompt: "Sign in to Linear" },
          startedAt: T0,
          status: "open",
          subject: { taskId: "task_b" },
        },
      },
    });
    expect(tasksAwaitingPerson(view, workingTable()).map((task) => task.id)).toEqual(["task_b"]);
  });

  it("excludes tasks whose open interaction was introduced at or after introducedBefore", () => {
    const view = baseView({
      interactions: {
        int_older: {
          interactionId: "int_older",
          introducedAt: 4,
          request: { kind: "approval", prompt: "Approve older?" },
          startedAt: T0,
          status: "open",
          subject: { callId: "call_agent_a" },
        },
        int_newer: {
          interactionId: "int_newer",
          introducedAt: 7,
          request: { kind: "approval", prompt: "Approve newer?" },
          startedAt: T0,
          status: "open",
          subject: { callId: "call_agent_b" },
        },
      },
    });
    expect(
      tasksAwaitingPerson(view, workingTable(), { introducedBefore: 7 }).map((task) => task.id),
    ).toEqual(["task_a"]);
    expect(tasksAwaitingPerson(view, workingTable(), { introducedBefore: 4 })).toEqual([]);
  });

  it("selects a multi-approval task when one approval was answered earlier and another remains unanswered, unless answered in the current delivery", () => {
    const view = baseView({
      interactions: {
        int_a1: {
          interactionId: "int_a1",
          introducedAt: 4,
          request: { kind: "approval", prompt: "Approve first?" },
          startedAt: T0,
          status: "open",
          subject: { callId: "call_agent_a" },
        },
        int_a2: {
          interactionId: "int_a2",
          introducedAt: 4,
          request: { kind: "approval", prompt: "Approve second?" },
          startedAt: T0,
          status: "open",
          subject: { callId: "call_agent_a" },
        },
      },
      responses: {
        resp_a1: {
          deliveryId: "d_first",
          interactionId: "int_a1",
          introducedAt: 5,
          responseId: "resp_a1",
          startedAt: T0,
          status: "admitted",
        },
      },
    });
    expect(
      tasksAwaitingPerson(view, workingTable(), {
        excludeDeliveryIds: new Set(["d_later"]),
        introducedBefore: 6,
      }).map((task) => task.id),
    ).toEqual(["task_a"]);
    expect(
      tasksAwaitingPerson(view, workingTable(), {
        excludeDeliveryIds: new Set(["d_first"]),
        introducedBefore: 6,
      }),
    ).toEqual([]);
  });

  it("includes a partially superseded agent task whose interaction was withdrawn in the interrupted attempt", () => {
    const view = baseView({
      interactions: {
        int_partial: {
          closedAt: 10,
          interactionId: "int_partial",
          introducedAt: 4,
          outcome: "withdrawn",
          reason: "superseded-by-message",
          request: { kind: "approval", prompt: "Approve?" },
          startedAt: T0,
          status: "settled",
          subject: { callId: "call_agent_a" },
        },
        int_older_withdrawn: {
          closedAt: 8,
          interactionId: "int_older_withdrawn",
          introducedAt: 4,
          outcome: "withdrawn",
          reason: "superseded-by-message",
          request: { kind: "approval", prompt: "Older?" },
          startedAt: T0,
          status: "settled",
          subject: { callId: "call_agent_b" },
        },
      },
    });
    expect(
      tasksAwaitingPerson(view, workingTable(), { supersededSince: 9 }).map((task) => task.id),
    ).toEqual(["task_a"]);
    expect(tasksAwaitingPerson(view, workingTable())).toEqual([]);
  });
});
