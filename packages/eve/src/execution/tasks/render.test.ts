import { describe, expect, it } from "vitest";

import {
  readTaskResults,
  renderModelOutputText,
  renderTaskResults,
  renderTaskWaitResult,
  renderTasksNote,
} from "#execution/tasks/render.js";

describe("renderTaskResults", () => {
  it("cuts a one-line body at the budget instead of dropping it", () => {
    const body = JSON.stringify({ id: "abc123", data: "x".repeat(60_000) });
    const [block] = readTaskResults(
      renderTaskResults([{ body, status: "completed", taskId: "lookup-1", tool: "lookup" }]),
    );

    expect(block!.body.endsWith("[truncated]")).toBe(true);
    const kept = block!.body.replace(/\n?\[truncated\]$/, "");
    expect(body.startsWith(kept)).toBe(true);
    expect(kept.length).toBeGreaterThan(50_000);
  });

  it("cuts a later body on a character boundary when an earlier one used most of the budget", () => {
    const [, second] = readTaskResults(
      renderTaskResults([
        { body: "a".repeat(50 * 1024 - 100), status: "completed", taskId: "a-1", tool: "a" },
        { body: "😀".repeat(1_000), status: "completed", taskId: "b-1", tool: "b" },
      ]),
    );

    expect(second!.body).toMatch(/^(?:😀)+\n\[truncated\]$/u);
  });
});

describe("renderTaskWaitResult", () => {
  it("tells the model to wait again when a result arrives while another task works", () => {
    const text = renderTaskWaitResult(
      {
        status: "settled",
        settled: [{ id: "compile_report-a1", status: "completed" }],
        awaiting: [],
        working: ["compile_report-b2"],
      },
      1000,
    );
    expect(text).toBe(
      "compile_report-a1 completed; its result follows. 1 task is still working: compile_report-b2. " +
        "If your reply needs its result, call eve__task_wait again before replying.",
    );
  });

  it("names several working tasks' results in the plural", () => {
    const text = renderTaskWaitResult(
      {
        status: "settled",
        settled: [{ id: "a", status: "completed" }],
        awaiting: [],
        working: ["b", "c"],
      },
      1000,
    );
    expect(text).toContain("If your reply needs their results, call eve__task_wait again");
  });

  it("adds nothing once every task has settled", () => {
    const text = renderTaskWaitResult(
      {
        status: "settled",
        settled: [{ id: "a", status: "completed" }],
        awaiting: [],
        working: [],
      },
      1000,
    );
    expect(text).toBe("a completed; its result follows.");
  });

  it("keeps the timeout and interrupt text unchanged when no task waits on the person", () => {
    expect(renderTaskWaitResult({ status: "timeout", awaiting: [], working: ["a"] }, 4000)).toBe(
      "Stopped waiting after 4s; 1 task is still working. Its result arrives before your turn ends; wait again only if you need it now.",
    );
    expect(
      renderTaskWaitResult({ status: "interrupt", awaiting: [], working: ["a", "b"] }, 14),
    ).toBe(
      "A new message arrived, so the wait ended after 14ms; 2 tasks are still working. Read the message, answer it if it asks you something, and decide whether it changes this work: keep the tasks, call an agent again with its taskId to correct it, or stop a task with eve__task_cancel.",
    );
  });

  it("names a task waiting on the person when the wait times out", () => {
    const awaiting = [{ id: "agent-x", waitingOn: ["approval"] }];
    expect(renderTaskWaitResult({ status: "timeout", awaiting, working: [] }, 4000)).toBe(
      "Stopped waiting after 4s; 1 task is waiting on the person's answer: agent-x (approval). The waiting task continues once they answer; don't redo or re-ask it.",
    );
    expect(renderTaskWaitResult({ status: "timeout", awaiting, working: ["b"] }, 4000)).toBe(
      "Stopped waiting after 4s; 1 task is still working and 1 task is waiting on the person's answer: agent-x (approval). Its result arrives before your turn ends; wait again only if you need it now. The waiting task continues once they answer; don't redo or re-ask it.",
    );
  });

  it("names several tasks waiting on the person in the plural", () => {
    const text = renderTaskWaitResult(
      {
        status: "timeout",
        awaiting: [
          { id: "a", waitingOn: ["approval"] },
          { id: "b", waitingOn: ["question", "sign-in"] },
        ],
        working: [],
      },
      4000,
    );
    expect(text).toBe(
      "Stopped waiting after 4s; 2 tasks are waiting on the person's answers: a (approval), b (question and sign-in). The waiting tasks continue once they answer; don't redo or re-ask them.",
    );
  });

  it("never tells the model to keep a task that waits on the person when a message interrupts", () => {
    const awaiting = [{ id: "agent-x", waitingOn: ["approval"] }];
    expect(renderTaskWaitResult({ status: "interrupt", awaiting, working: [] }, 14)).toBe(
      "A new message arrived, so the wait ended after 14ms; 1 task was waiting on the person's answer: agent-x (approval). Read the message and answer it; the [Tasks] note shows whether that task still waits.",
    );
    expect(
      renderTaskWaitResult(
        {
          status: "interrupt",
          awaiting: [...awaiting, { id: "agent-y", waitingOn: ["question"] }],
          working: [],
        },
        14,
      ),
    ).toBe(
      "A new message arrived, so the wait ended after 14ms; 2 tasks were waiting on the person's answers: agent-x (approval), agent-y (question). Read the message and answer it; the [Tasks] note shows whether those tasks still wait.",
    );
    expect(renderTaskWaitResult({ status: "interrupt", awaiting, working: ["b"] }, 14)).toBe(
      "A new message arrived, so the wait ended after 14ms; 1 task is still working and 1 task was waiting on the person's answer: agent-x (approval). Read the message, answer it if it asks you something, and decide whether it changes this work: keep the task, call an agent again with its taskId to correct it, or stop a task with eve__task_cancel. The [Tasks] note shows whether the waiting task still waits.",
    );
    expect(
      renderTaskWaitResult(
        {
          status: "interrupt",
          awaiting: [...awaiting, { id: "agent-y", waitingOn: ["question"] }],
          working: ["b"],
        },
        14,
      ),
    ).toBe(
      "A new message arrived, so the wait ended after 14ms; 1 task is still working and 2 tasks were waiting on the person's answers: agent-x (approval), agent-y (question). Read the message, answer it if it asks you something, and decide whether it changes this work: keep the task, call an agent again with its taskId to correct it, or stop a task with eve__task_cancel. The [Tasks] note shows whether the waiting tasks still wait.",
    );
  });

  it("names a task waiting on the person after a result settles", () => {
    const text = renderTaskWaitResult(
      {
        status: "settled",
        settled: [{ id: "a", status: "completed" }],
        awaiting: [{ id: "agent-x", waitingOn: ["approval"] }],
        working: [],
      },
      1000,
    );
    expect(text).toBe(
      "a completed; its result follows. 1 task is waiting on the person's answer: agent-x (approval).",
    );
  });
});

describe("renderTasksNote", () => {
  it("marks a working task that waits on the person with the kinds it waits on", () => {
    expect(
      renderTasksNote({
        idle: [],
        working: [
          { id: "a", tool: "agent" },
          { id: "b", tool: "agent", waitingOn: ["approval"] },
          { id: "c", tool: "lookup", waitingOn: ["question", "sign-in"] },
          { id: "d", tool: "agent", waitingOn: ['odd"<kind>'] },
        ],
      }),
    ).toBe(
      [
        "[Tasks]",
        "<tasks>",
        '<task id="a" tool="agent" status="working"/>',
        '<task id="b" tool="agent" status="waiting_on_person" waitingOn="approval"/>',
        '<task id="c" tool="lookup" status="waiting_on_person" waitingOn="question sign-in"/>',
        '<task id="d" tool="agent" status="waiting_on_person" waitingOn="odd&quot;&lt;kind&gt;"/>',
        "</tasks>",
      ].join("\n"),
    );
  });
});

describe("renderModelOutputText", () => {
  it("renders error-text model outputs as plain text instead of raw JSON", () => {
    expect(renderModelOutputText({ type: "error-text", value: "boom\n[exit code: 1]" })).toBe(
      "boom\n[exit code: 1]",
    );
  });
});
