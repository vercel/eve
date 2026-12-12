import { describe, expect, it } from "vitest";
import {
  cancelTask,
  createTask,
  idleTasks,
  isTaskAvailable,
  markTaskRunStarted,
  recordTaskRun,
  retireIdleResumableTasks,
  settleTaskCalls,
  taskCancelResult,
  taskPauseWake,
  taskRequestKinds,
  tasksAwaitingPerson,
  tasksWithResults,
  taskWaitResult,
  type TaskTable,
} from "#execution/tasks/table.js";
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
      tasksAwaitingPerson(view, workingTable(), new Set(["d_later"])).map((task) => task.id),
    ).toEqual(["task_a"]);
    expect(tasksAwaitingPerson(view, workingTable(), new Set(["d_first"]))).toEqual([]);
  });
});

describe("retireIdleResumableTasks", () => {
  it("retires idle resumable tasks including unstarted cancelled serve tasks while keeping unread results and working tasks", () => {
    let table: TaskTable = { tasks: [] };

    const idleAgent = createTask(table, {
      callId: "call_agent",
      kind: "agent",
      name: "researcher",
      resumable: true,
      turnId: "turn_0",
    });
    table = recordTaskRun(idleAgent.table, idleAgent.taskId, {
      hookToken: "hook_agent",
      runId: "run_agent",
    });
    table = markTaskRunStarted(table, idleAgent.taskId, "run_agent").table;
    table = settleTaskCalls(table, {
      callIds: ["call_agent"],
      outcome: { output: "unread summary", status: "completed" },
      taskId: idleAgent.taskId,
    }).table;

    const unstartedCancelledServe = createTask(table, {
      callId: "call_serve",
      kind: "tool",
      name: "watcher",
      resumable: true,
      turnId: "turn_0",
    });
    table = recordTaskRun(unstartedCancelledServe.table, unstartedCancelledServe.taskId, {
      hookToken: "hook_serve",
      runId: "run_serve",
    });
    table = cancelTask(table, unstartedCancelledServe.taskId).table;

    const workingAgent = createTask(table, {
      callId: "call_working",
      kind: "agent",
      name: "worker",
      resumable: true,
      turnId: "turn_1",
    });
    table = recordTaskRun(workingAgent.table, workingAgent.taskId, {
      hookToken: "hook_working",
      runId: "run_working",
    });
    table = markTaskRunStarted(table, workingAgent.taskId, "run_working").table;

    const oneShot = createTask(table, {
      callId: "call_oneshot",
      kind: "tool",
      name: "deploy",
      resumable: false,
      turnId: "turn_0",
    });
    table = recordTaskRun(oneShot.table, oneShot.taskId, {
      hookToken: "hook_oneshot",
      runId: "run_oneshot",
    });
    table = settleTaskCalls(table, {
      callIds: ["call_oneshot"],
      outcome: { output: "deployed", status: "completed" },
      taskId: oneShot.taskId,
    }).table;

    const { retired, table: next } = retireIdleResumableTasks(table);

    expect(retired).toEqual([
      { run: { hookToken: "hook_agent", runId: "run_agent" }, taskId: idleAgent.taskId },
      {
        run: { hookToken: "hook_serve", runId: "run_serve" },
        taskId: unstartedCancelledServe.taskId,
      },
    ]);
    expect(idleTasks(next)).toEqual([]);

    const retiredAgent = next.tasks.find((task) => task.id === idleAgent.taskId)!;
    expect(retiredAgent.cancelled).toBe(true);
    expect(retiredAgent.resumable).toBe(false);
    expect(retiredAgent.held).toBeUndefined();
    expect(retiredAgent.run?.runId).toBe("run_agent");
    expect(retiredAgent.results).toEqual([
      {
        calls: [{ callId: "call_agent", turnId: "turn_0" }],
        output: "unread summary",
        status: "completed",
      },
    ]);
    expect(isTaskAvailable(retiredAgent, "researcher")).toBe(false);
    expect(taskCancelResult(next, idleAgent.taskId)).toEqual({
      resumable: false,
      status: "already_finished",
      tool: "researcher",
    });
    expect(tasksWithResults(next).map((task) => task.id)).toContain(idleAgent.taskId);

    const retiredServe = next.tasks.find((task) => task.id === unstartedCancelledServe.taskId)!;
    expect(retiredServe.cancelled).toBe(true);
    expect(retiredServe.resumable).toBe(false);
    expect(retiredServe.held).toBeUndefined();
    expect(retiredServe.run?.runId).toBe("run_serve");
    expect(isTaskAvailable(retiredServe, "watcher")).toBe(false);

    const untouchedWorking = next.tasks.find((task) => task.id === workingAgent.taskId)!;
    expect(untouchedWorking.cancelled).toBeUndefined();
    expect(untouchedWorking.resumable).toBe(true);
    expect(untouchedWorking.calls).toEqual([{ callId: "call_working", turnId: "turn_1" }]);

    const untouchedOneShot = next.tasks.find((task) => task.id === oneShot.taskId)!;
    expect(untouchedOneShot.cancelled).toBeUndefined();
    expect(untouchedOneShot.run?.runId).toBe("run_oneshot");
  });
});

describe("taskRequestKinds", () => {
  it("names each working task's unanswered request kinds in the order they opened, tool tasks included", () => {
    const view = baseView({
      interactions: {
        int_question: {
          interactionId: "int_question",
          introducedAt: 6,
          request: { kind: "question", prompt: "Which region?" },
          startedAt: T0,
          status: "open",
          subject: { taskId: "task_a" },
        },
        int_approval: {
          interactionId: "int_approval",
          introducedAt: 4,
          request: { kind: "approval", prompt: "Approve?" },
          startedAt: T0,
          status: "open",
          subject: { callId: "call_agent_a" },
        },
        int_second_approval: {
          interactionId: "int_second_approval",
          introducedAt: 7,
          request: { kind: "approval", prompt: "Approve again?" },
          startedAt: T0,
          status: "open",
          subject: { taskId: "task_a" },
        },
        int_tool: {
          interactionId: "int_tool",
          introducedAt: 5,
          request: { kind: "budget", prompt: "Continue past limit?" },
          startedAt: T0,
          status: "open",
          subject: { callId: "call_tool" },
        },
      },
    });
    expect(Object.fromEntries(taskRequestKinds(view, workingTable()))).toEqual({
      task_a: ["approval", "question"],
      task_tool: ["session-limit"],
    });
  });

  it("leaves out a request whose answer is in flight and a sign-in that waits on the parent's card", () => {
    const view = baseView({
      interactions: {
        int_answered: {
          interactionId: "int_answered",
          introducedAt: 4,
          request: { kind: "approval", prompt: "Approve A?" },
          startedAt: T0,
          status: "open",
          subject: { callId: "call_agent_a" },
        },
        int_parent_sign_in: {
          interactionId: "int_parent_sign_in",
          introducedAt: 5,
          request: { kind: "sign-in", prompt: "Sign in to Weather" },
          startedAt: T0,
          status: "open",
          subject: { turnId: "turn_0" },
        },
        int_child_waits_on_parent: {
          interactionId: "int_child_waits_on_parent",
          introducedAt: 6,
          request: {
            kind: "sign-in",
            prompt: "Sign in to Weather",
            signIn: { name: "weather", waitsOn: "int_parent_sign_in" },
          },
          startedAt: T0,
          status: "open",
          subject: { taskId: "task_b" },
        },
      },
      responses: {
        resp_answered: {
          deliveryId: "d1",
          interactionId: "int_answered",
          introducedAt: 7,
          responseId: "resp_answered",
          startedAt: T0,
          status: "submitted",
        },
      },
    });
    expect(taskRequestKinds(view, workingTable()).size).toBe(0);
  });
});

describe("taskWaitResult", () => {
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
    },
  });

  it("splits tasks waiting on the person from the tasks still working", () => {
    expect(taskWaitResult(view, workingTable(), { interrupted: true, timedOut: false })).toEqual({
      awaiting: [{ id: "task_a", waitingOn: ["approval"] }],
      status: "interrupt",
      working: ["task_b", "task_tool"],
    });
  });

  it("keeps waiting while every working task waits on the person", () => {
    const onlyA = { tasks: workingTable().tasks.filter((record) => record.id === "task_a") };
    expect(taskWaitResult(view, onlyA, { interrupted: false, timedOut: false })).toBeUndefined();
    expect(taskWaitResult(view, onlyA, { interrupted: false, timedOut: true })).toEqual({
      awaiting: [{ id: "task_a", waitingOn: ["approval"] }],
      status: "timeout",
      working: [],
    });
  });
});

describe("taskPauseWake", () => {
  it("wakes on interrupt or when no tasks remain working without reading interactions", () => {
    const table = workingTable();
    expect(taskPauseWake(table, false)).toBeUndefined();
    expect(taskPauseWake(table, true)).toBe("interrupt");
    expect(taskPauseWake({ tasks: [] }, false)).toBe("settled");
  });
});
