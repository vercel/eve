import { describe, expect, it } from "vitest";

import {
  createTask,
  settleRemainingTaskCalls,
  takeTaskResults,
  taskWaitResult,
  type TaskTable,
} from "#execution/tasks/table.js";

function tableWith(settledCount: number, workingCount: number): TaskTable {
  let table: TaskTable = { tasks: [] };
  const ids: string[] = [];
  for (let index = 0; index < settledCount + workingCount; index += 1) {
    const created = createTask(table, {
      callId: `call-${String(index)}`,
      kind: "agent",
      name: "worker",
      resumable: false,
      turnId: "turn_0",
    });
    table = created.table;
    ids.push(created.taskId);
  }
  for (const id of ids.slice(0, settledCount)) {
    table = settleRemainingTaskCalls(table, id, { output: "done", status: "completed" }).table;
  }
  return table;
}

const NO_WAKE = { interrupted: false, timedOut: false };

describe("taskWaitResult", () => {
  it("stays parked in all mode while only some tasks have settled", () => {
    expect(taskWaitResult(tableWith(1, 2), { ...NO_WAKE, mode: "all" })).toBeUndefined();
  });

  it("wakes in all mode once every task has settled", () => {
    const result = taskWaitResult(tableWith(3, 0), { ...NO_WAKE, mode: "all" });
    expect(result).toMatchObject({ status: "settled", working: [] });
    expect(result?.status === "settled" ? result.settled : []).toHaveLength(3);
  });

  it("wakes in any mode as soon as one task has settled", () => {
    const result = taskWaitResult(tableWith(1, 2), { ...NO_WAKE, mode: "any" });
    expect(result).toMatchObject({ status: "settled" });
    expect(result?.status === "settled" ? result.settled : []).toHaveLength(1);
    expect(result?.working).toHaveLength(2);
  });

  it("stays parked in any mode while nothing has settled", () => {
    expect(taskWaitResult(tableWith(0, 3), { ...NO_WAKE, mode: "any" })).toBeUndefined();
  });

  it.each(["all", "any"] as const)("wakes at once in %s mode when no task is working", (mode) => {
    expect(taskWaitResult(tableWith(0, 0), { ...NO_WAKE, mode })).toEqual({
      settled: [],
      status: "settled",
      working: [],
    });
  });

  it.each([
    { mode: "all", settled: 0 },
    { mode: "all", settled: 1 },
    { mode: "any", settled: 0 },
  ] as const)("ends a $mode wait on interrupt with $settled settled and working tasks", (input) => {
    const result = taskWaitResult(tableWith(input.settled, 2), {
      interrupted: true,
      mode: input.mode,
      timedOut: false,
    });
    expect(result).toMatchObject({ status: "interrupt" });
    expect(result?.working).toHaveLength(2);
  });

  it.each([
    { mode: "all", settled: 0 },
    { mode: "all", settled: 1 },
    { mode: "any", settled: 0 },
  ] as const)("ends a $mode wait on timeout with $settled settled and working tasks", (input) => {
    const result = taskWaitResult(tableWith(input.settled, 2), {
      interrupted: false,
      mode: input.mode,
      timedOut: true,
    });
    expect(result).toMatchObject({ status: "timeout" });
    expect(result?.working).toHaveLength(2);
  });

  it("leaves results of tasks settled before an interrupt to drain on the next step", () => {
    const table = tableWith(1, 2);
    expect(
      taskWaitResult(table, { interrupted: true, mode: "all", timedOut: false }),
    ).toMatchObject({ status: "interrupt" });
    expect(takeTaskResults(table).taken).toHaveLength(1);
  });
});
