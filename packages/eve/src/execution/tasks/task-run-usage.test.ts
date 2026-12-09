import { applyRunMessagesStep } from "#hosts/workflow/tools/apply-run-messages-step.js";
import { describe, expect, it, vi } from "vitest";
import { installWorkflowHost } from "#hosts/workflow/host/host.js";

import type { DurableSession, DurableSessionState } from "#execution/durable-session-store.js";
import type { SessionView } from "#harness/session-machine/view.js";
import type { SessionEvent } from "#protocol/session-event.js";
import type { SessionInbox } from "#execution/session-inbox/inbox.js";
import { SessionInputQueue } from "#execution/session/input-queue.js";
import { SessionStateCursor } from "#execution/session/state-cursor.js";
import { SessionExecution, type SessionTurnHost } from "#execution/session/turn.js";
import { sleep } from "#compiled/@workflow/core/index.js";
import { dispatchCoordinationStep } from "#hosts/workflow/host/dispatch-step.js";
import { turnStep } from "#hosts/workflow/host/turn-step.js";
import {
  cancelTasksStep,
  DEPLOYMENT_HANDOFF_TASK_END_REASON,
  retireIdleTasksStep,
} from "#hosts/workflow/tasks/steps.js";
import {
  cancelTask,
  createTask,
  findTask,
  markTaskRunStarted,
  readTaskTable,
  recordTaskRun,
  settleTaskCalls,
  writeTaskTable,
} from "#execution/tasks/table.js";
import { SESSION_PROJECTION_STATE_KEY, storedProjection } from "#harness/session-machine/view.js";
import { foldReceivedEvent } from "#protocol/session-projection/fold.js";
import type { WorkflowToolRunRef } from "#execution/tools/workflow/messages.js";
import { sessionUsage } from "#harness/session-usage.js";
import { checkSessionUsageLimit } from "#harness/hitl/budget.js";
import { createTestSessionState } from "#testing/session-state.js";
import { withSessionUsage } from "#testing/session-usage.js";
import type { TokenUsage } from "#shared/token-usage.js";

const WORKFLOW_TURN_HOST: SessionTurnHost = {
  applyRunMessages: (input) => applyRunMessagesStep(input),
  dispatchRuns: (input) => dispatchCoordinationStep(input),
  runTurnStep: (input) => turnStep(input),
  until: (at) => sleep(new Date(at)),
};

const publishedFacts = vi.hoisted((): SessionEvent[] => []);
const sentCommands = vi.hoisted(() => vi.fn(async (_token: string, _message: unknown) => {}));
const stopRunsMock = vi.hoisted(() =>
  vi.fn(
    async (
      targets: readonly { readonly run: { readonly runId: string }; readonly ends: boolean }[],
      _stop: unknown,
      _options?: unknown,
    ) => targets.filter((target) => target.ends).map((target) => target.run.runId),
  ),
);

vi.mock("#hosts/workflow/runtime/runtime.js", () => ({ resumeHook: sentCommands }));

vi.mock("#execution/stop-runs.js", () => ({
  stopRuns: stopRunsMock,
  waitedCallRuns: () => [],
}));

vi.mock("#execution/publish-session-events.js", async () => {
  const { readDurableSession, replaceDurableSessionSnapshot } =
    await import("#execution/durable-session-store.js");
  const { sessionView } = await import("#harness/session-machine/commit.js");
  const { SESSION_PROJECTION_STATE_KEY, storedProjection } =
    await import("#harness/session-machine/view.js");
  const { copyView, foldReceivedEvent } = await import("#protocol/session-projection/fold.js");
  return {
    followInterruptedAttempt: (_writable: unknown, state: DurableSessionState) => state,
    readOrphanedLines: async () => [],
    enterSessionStep: (input: object) => ({ ...input, rerun: false }),
    commitSessionStep: async (
      target: { serializedContext: Record<string, unknown>; sessionState: DurableSessionState },
      decide: (view: SessionView) => readonly { readonly events: readonly SessionEvent[] }[],
    ) => {
      const session = readDurableSession(target.sessionState);
      const projection = storedProjection(session.state);
      const view = copyView(projection.view);
      for (const transition of decide(sessionView(projection, session.state)))
        for (const event of transition.events) {
          publishedFacts.push(event);
          foldReceivedEvent(view, { ...event, meta: { endOfLine: false } });
        }
      const state = { ...session.state, [SESSION_PROJECTION_STATE_KEY]: { ...projection, view } };
      return {
        serializedContext: target.serializedContext,
        sessionState: replaceDurableSessionSnapshot({
          session: { ...session, state },
          state: target.sessionState,
        }),
      };
    },
  };
});

installWorkflowHost();

function usage(inputTokens: number, costUsd?: number): TokenUsage {
  return { cacheReadTokens: 0, cacheWriteTokens: 0, costUsd, inputTokens, outputTokens: 0 };
}

function sessionWithTask(input: {
  readonly name: string;
  readonly ownInputTokens: number;
  readonly cancelled?: boolean;
}): {
  readonly cursor: SessionStateCursor;
  readonly execution: SessionExecution;
  readonly from: WorkflowToolRunRef;
} {
  const base = createTestSessionState({ sessionId: `${input.name}-parent` });
  const created = createTask(readTaskTable(undefined), {
    callId: `${input.name}-call`,
    kind: "agent",
    name: input.name,
    resumable: true,
    turnId: "turn_1",
  });
  const runId = `${input.name}-run`;
  const table = recordTaskRun(created.table, created.taskId, {
    hookToken: `${runId}-control`,
    runId,
  });
  const snapshot = writeTaskTable(
    withSessionUsage(base.snapshot.session, usage(input.ownInputTokens)),
    input.cancelled ? cancelTask(table, created.taskId).table : table,
  );
  const inbox = {
    claimSessionHooks: vi.fn(),
    onDelivery: () => () => {},
    onInterrupt: () => () => {},
    takeLeading: () => [],
  } as Partial<SessionInbox> as SessionInbox;
  const cursor = new SessionStateCursor({
    history: [],
    inbox,
    serializedContext: {},
    sessionState: { ...base, snapshot: { session: snapshot } },
    sessionWritable: new WritableStream<Uint8Array>(),
  });
  const execution = new SessionExecution({
    host: WORKFLOW_TURN_HOST,
    cursor,
    inbox,
    queue: new SessionInputQueue([]),
    sessionId: base.sessionId,
  });
  const from: WorkflowToolRunRef = {
    callId: `${input.name}-call`,
    input: {},
    runId,
    sequence: 1,
    stepIndex: 0,
    taskId: created.taskId,
    toolName: input.name,
    turnId: "turn_1",
  };
  return { cursor, execution, from };
}

function committed(cursor: SessionStateCursor): DurableSession {
  return cursor.sessionState.snapshot.session;
}

function spent(cursor: SessionStateCursor): TokenUsage {
  return sessionUsage(committed(cursor));
}

describe("delegated agent usage", () => {
  it("ends only the recorded cancelled run when its control hook becomes ready", async () => {
    const alice = sessionWithTask({ name: "reviewer", ownInputTokens: 100, cancelled: true });
    publishedFacts.length = 0;
    sentCommands.mockClear();
    await alice.execution.handleWorkflowMessage({
      from: { ...alice.from, runId: "stale-run" },
      kind: "started",
    });
    expect(sentCommands).not.toHaveBeenCalled();

    await alice.execution.handleWorkflowMessage({ from: alice.from, kind: "started" });
    expect(sentCommands).toHaveBeenCalledExactlyOnceWith("reviewer-run-control", {
      kind: "end",
      reason: "The task was cancelled.",
    });
    expect(publishedFacts).toEqual([]);
    const task = readTaskTable(committed(alice.cursor).state).tasks[0];
    expect(task?.cancelled).toBe(true);
    expect(task?.run?.runId).toBe(alice.from.runId);
    expect(task?.calls).toEqual([]);

    await alice.execution.handleWorkflowMessage({
      from: alice.from,
      kind: "outcome",
      result: { status: "cancelled" },
    });
    expect(readTaskTable(committed(alice.cursor).state).tasks[0]?.run).toBeUndefined();
    expect(publishedFacts).toEqual([]);
  });

  it("counts cancelled run usage as it arrives, then only the final delta without restoring its task", async () => {
    const alice = sessionWithTask({
      name: "reviewer",
      ownInputTokens: 100,
      cancelled: true,
    });
    publishedFacts.length = 0;
    await alice.execution.handleWorkflowMessage({
      from: { ...alice.from, runId: "stale-run" },
      kind: "usage",
      usage: usage(900),
    });
    expect(spent(alice.cursor)).toEqual(usage(100));

    const report = { from: alice.from, kind: "usage" as const, usage: usage(300, 0.25) };
    await alice.execution.handleWorkflowMessage(report);
    await alice.execution.handleWorkflowMessage(report);

    expect(spent(alice.cursor)).toEqual(usage(400, 0.25));
    expect(
      checkSessionUsageLimit({
        canAsk: false,
        session: committed(alice.cursor),
        turnSequence: 0,
        usage: spent(alice.cursor),
        limit: ({ window }) => window.inputTokens >= 400,
      }),
    ).toMatchObject({
      kind: "fail",
      code: "SESSION_USAGE_LIMIT_REACHED",
      details: { total: { inputTokens: 400 } },
    });
    expect(readTaskTable(committed(alice.cursor).state).tasks[0]?.run?.runId).toBe(
      alice.from.runId,
    );
    expect(publishedFacts.filter((event) => event.type === "usage.recorded")).toEqual([
      expect.objectContaining({
        data: expect.objectContaining({ kind: "delegated-late", usage: usage(300, 0.25) }),
      }),
    ]);
    expect(
      publishedFacts.filter((event) => event.type === "usage.recorded").map((event) => event.scope),
    ).toEqual([undefined]);

    const outcome = {
      from: alice.from,
      kind: "outcome" as const,
      result: { status: "cancelled" as const },
      usage: usage(500, 0.4),
    };
    await alice.execution.handleWorkflowMessage(outcome);
    await alice.execution.handleWorkflowMessage(outcome);
    await alice.execution.handleWorkflowMessage(report);

    expect(spent(alice.cursor)).toEqual(usage(600, 0.4));
    expect(publishedFacts.filter((event) => event.type === "usage.recorded")).toEqual([
      expect.objectContaining({ data: expect.objectContaining({ kind: "delegated-late" }) }),
      expect.objectContaining({
        data: expect.objectContaining({
          kind: "delegated-late",
          usage: expect.objectContaining({ inputTokens: 200 }),
        }),
      }),
    ]);
    expect(
      publishedFacts.filter((event) => event.type === "usage.recorded").map((event) => event.scope),
    ).toEqual([undefined, undefined]);
    const task = readTaskTable(committed(alice.cursor).state).tasks[0];
    expect(task?.calls).toEqual([]);
    expect(task?.run).toBeUndefined();
  });

  it("reclaims a run address once stopping it confirms outright cancellation", async () => {
    const alice = sessionWithTask({ name: "reviewer", ownInputTokens: 100 });
    await alice.cursor.advance((state) =>
      cancelTasksStep({
        ...state,
        reason: "task-cancel",
        taskIds: [alice.from.taskId!],
      }),
    );

    const task = readTaskTable(committed(alice.cursor).state).tasks[0];
    expect(task?.calls).toEqual([]);
    expect(task?.run).toBeUndefined();
  });

  it("counts a task's usage once from its replies, usage reports, and outcome, however often they arrive, against the session's limits", async () => {
    const alice = sessionWithTask({
      name: "reviewer",
      ownInputTokens: 100,
    });
    const { from } = alice;
    const reply = {
      callIds: [from.callId],
      from,
      kind: "reply" as const,
      output: "The plan looks ready.",
      usage: usage(300, 0.25),
    };
    await alice.execution.handleWorkflowMessage(reply);
    await alice.execution.handleWorkflowMessage(reply);

    expect(spent(alice.cursor)).toEqual(usage(400, 0.25));

    await alice.execution.handleWorkflowMessage({ from, kind: "usage", usage: usage(600, 0.5) });

    expect(spent(alice.cursor)).toEqual(usage(700, 0.5));
    const budget = () =>
      checkSessionUsageLimit({
        canAsk: false,
        session: committed(alice.cursor),
        turnSequence: 0,
        usage: spent(alice.cursor),
        limit: ({ window }) => window.inputTokens >= 1_000,
      });
    expect(budget().kind).toBe("within");

    const outcome = {
      from,
      kind: "outcome" as const,
      result: { output: "Reviewed.", status: "completed" as const },
      usage: usage(900, 0.75),
    };
    await alice.execution.handleWorkflowMessage(outcome);
    await alice.execution.handleWorkflowMessage(outcome);

    expect(spent(alice.cursor)).toEqual(usage(1_000, 0.75));
    expect(budget()).toMatchObject({
      kind: "fail",
      code: "SESSION_USAGE_LIMIT_REACHED",
      details: { total: { inputTokens: 1_000 } },
    });
  });

  it("retires idle resumable tasks on deployment handoff, emits task.ended, counts late usage, and preserves unread results", async () => {
    const base = createTestSessionState({ sessionId: "handoff-parent" });
    let table = readTaskTable(undefined);
    const idle = createTask(table, {
      callId: "call_idle",
      kind: "agent",
      name: "researcher",
      resumable: true,
      turnId: "turn_1",
    });
    table = recordTaskRun(idle.table, idle.taskId, {
      hookToken: "idle-run-control",
      runId: "idle-run",
    });
    table = markTaskRunStarted(table, idle.taskId, "idle-run").table;
    table = settleTaskCalls(table, {
      callIds: ["call_idle"],
      outcome: { output: "draft notes", status: "completed" },
      taskId: idle.taskId,
    }).table;

    const withUsage = withSessionUsage(base.snapshot.session, usage(100));
    const projection = storedProjection(withUsage.state);
    const taskStarted: SessionEvent = {
      data: {
        kind: "agent",
        name: "researcher",
        startedBy: { callId: "call_idle" },
        taskId: idle.taskId,
      },
      type: "task.started",
    };
    foldReceivedEvent(projection.view, { ...taskStarted, meta: { endOfLine: false } });
    const sessionWithProjection = {
      ...withUsage,
      state: {
        ...withUsage.state,
        [SESSION_PROJECTION_STATE_KEY]: projection,
      },
    };
    const snapshot = writeTaskTable(sessionWithProjection, table);
    const inbox = {
      claimSessionHooks: vi.fn(),
      onDelivery: () => () => {},
      onInterrupt: () => () => {},
      takeLeading: () => [],
    } as Partial<SessionInbox> as SessionInbox;
    const cursor = new SessionStateCursor({
      history: [],
      inbox,
      serializedContext: {},
      sessionState: { ...base, snapshot: { session: snapshot } },
      sessionWritable: new WritableStream<Uint8Array>(),
    });
    const execution = new SessionExecution({
      cursor,
      host: WORKFLOW_TURN_HOST,
      inbox,
      queue: new SessionInputQueue([]),
      sessionId: base.sessionId,
    });

    publishedFacts.length = 0;
    sentCommands.mockClear();
    stopRunsMock.mockReset();
    stopRunsMock.mockResolvedValueOnce([]);

    await cursor.advance((state) => retireIdleTasksStep(state));

    expect(stopRunsMock).toHaveBeenCalledExactlyOnceWith(
      [{ ends: true, run: { hookToken: "idle-run-control", runId: "idle-run" } }],
      { kind: "end", reason: DEPLOYMENT_HANDOFF_TASK_END_REASON },
      { waitForEnd: false },
    );
    expect(publishedFacts).toEqual([
      {
        data: { outcome: "cancelled", reason: "deployment-handoff", taskId: idle.taskId },
        type: "task.ended",
      },
    ]);
    expect(storedProjection(committed(cursor).state).view.tasks[idle.taskId]).toMatchObject({
      outcome: "cancelled",
      reason: "deployment-handoff",
      status: "ended",
    });
    const retired = findTask(readTaskTable(committed(cursor).state), idle.taskId)!;
    expect(retired.cancelled).toBe(true);
    expect(retired.resumable).toBe(false);
    expect(retired.run?.runId).toBe("idle-run");
    expect(retired.results).toHaveLength(1);

    const from: WorkflowToolRunRef = {
      callId: "call_idle",
      input: {},
      runId: "idle-run",
      sequence: 1,
      stepIndex: 0,
      taskId: idle.taskId,
      toolName: "researcher",
      turnId: "turn_1",
    };
    await execution.handleWorkflowMessage({
      callIds: ["call_stray"],
      from,
      kind: "reply",
      output: "ignored stray reply",
    });
    expect(findTask(readTaskTable(committed(cursor).state), idle.taskId)?.results).toHaveLength(1);

    await execution.handleWorkflowMessage({ from, kind: "usage", usage: usage(250, 0.2) });
    expect(spent(cursor)).toEqual(usage(350, 0.2));

    await execution.handleWorkflowMessage({
      from,
      kind: "outcome",
      result: { status: "cancelled" },
      usage: usage(400, 0.35),
    });
    expect(spent(cursor)).toEqual(usage(500, 0.35));
    expect(publishedFacts.filter((event) => event.type === "task.ended")).toHaveLength(1);
    const finished = findTask(readTaskTable(committed(cursor).state), idle.taskId)!;
    expect(finished.run).toBeUndefined();
    expect(finished.results).toHaveLength(1);
  });

  it("clears retired task runs immediately when stopRuns cancels an unstarted cancelled serve task outright", async () => {
    const base = createTestSessionState({ sessionId: "handoff-outright-parent" });
    let table = readTaskTable(undefined);
    const serve = createTask(table, {
      callId: "call_serve",
      kind: "tool",
      name: "watcher",
      resumable: true,
      turnId: "turn_1",
    });
    table = recordTaskRun(serve.table, serve.taskId, {
      hookToken: "serve-run-control",
      runId: "serve-run",
    });
    table = cancelTask(table, serve.taskId).table;

    const working = createTask(table, {
      callId: "call_working",
      kind: "agent",
      name: "worker",
      resumable: true,
      turnId: "turn_1",
    });
    table = recordTaskRun(working.table, working.taskId, {
      hookToken: "working-run-control",
      runId: "working-run",
    });
    table = markTaskRunStarted(table, working.taskId, "working-run").table;

    const projection = storedProjection(base.snapshot.session.state);
    for (const [taskId, callId, kind, name] of [
      [serve.taskId, "call_serve", "tool", "watcher"],
      [working.taskId, "call_working", "agent", "worker"],
    ] as const) {
      const started: SessionEvent = {
        data: { kind, name, startedBy: { callId }, taskId },
        type: "task.started",
      };
      foldReceivedEvent(projection.view, { ...started, meta: { endOfLine: false } });
    }
    const snapshot = writeTaskTable(
      {
        ...base.snapshot.session,
        state: { ...base.snapshot.session.state, [SESSION_PROJECTION_STATE_KEY]: projection },
      },
      table,
    );
    const inbox = {
      claimSessionHooks: vi.fn(),
      onDelivery: () => () => {},
      onInterrupt: () => () => {},
      takeLeading: () => [],
    } as Partial<SessionInbox> as SessionInbox;
    const cursor = new SessionStateCursor({
      history: [],
      inbox,
      serializedContext: {},
      sessionState: { ...base, snapshot: { session: snapshot } },
      sessionWritable: new WritableStream<Uint8Array>(),
    });

    publishedFacts.length = 0;
    stopRunsMock.mockReset();
    stopRunsMock.mockResolvedValueOnce(["serve-run"]);

    await cursor.advance((state) => retireIdleTasksStep(state));

    expect(publishedFacts).toEqual([
      {
        data: { outcome: "cancelled", reason: "deployment-handoff", taskId: serve.taskId },
        type: "task.ended",
      },
    ]);
    const view = storedProjection(committed(cursor).state).view;
    expect(view.tasks[serve.taskId]?.status).toBe("ended");
    expect(view.tasks[working.taskId]?.status).toBe("running");

    const nextTable = readTaskTable(committed(cursor).state);
    const retiredServe = findTask(nextTable, serve.taskId)!;
    expect(retiredServe.cancelled).toBe(true);
    expect(retiredServe.resumable).toBe(false);
    expect(retiredServe.held).toBeUndefined();
    expect(retiredServe.run).toBeUndefined();

    const keptWorking = findTask(nextTable, working.taskId)!;
    expect(keptWorking.cancelled).toBeUndefined();
    expect(keptWorking.resumable).toBe(true);
    expect(keptWorking.run?.runId).toBe("working-run");
  });
});
