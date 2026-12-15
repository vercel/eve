import { describe, expect, it, vi } from "vitest";

import type {
  SessionInboxOwnership,
  SessionInboxPayload,
  SessionInboxReader,
} from "#execution/session-inbox/inbox.js";
import { SessionInputQueue } from "#execution/session/input-queue.js";
import { SessionStateCursor } from "#execution/session/state-cursor.js";
import { SessionExecution, type SessionTurnHost } from "#execution/session/turn.js";
import { withSessionStateDelta } from "#execution/session/step-state-delta.js";
import type { DurableStepResult, TurnStepInput } from "#execution/session/turn-step-types.js";
import { createTask, readTaskTable, writeTaskTable } from "#execution/tasks/table.js";
import { registerWorkflowToolRun } from "#execution/core/workflow-tool-runs.js";
import { promptCacheState, type PromptCacheState } from "#kernel/session-state.js";
import { createTestSessionState } from "#testing/session-state.js";

function createInbox(): SessionInboxReader &
  Pick<SessionInboxOwnership, "claimSessionHooks"> & {
    push(payload: SessionInboxPayload): void;
  } {
  const buffered: SessionInboxPayload[] = [];
  const waiters: Array<() => void> = [];
  const notify = () => {
    for (const wake of waiters.splice(0)) wake();
  };
  return {
    handoverObservation: undefined,
    ownerRunId: () => "test-run",
    drain: () => buffered.splice(0),
    restore: () => {},
    takeLeading: () => [],
    hasPending: () => buffered.length > 0,
    next: async () => {
      while (buffered.length === 0) {
        await new Promise<void>((resolve) => waiters.push(resolve));
      }
      return buffered.shift();
    },
    onDelivery: () => () => {},
    onInterrupt: () => () => {},
    push(payload) {
      buffered.push(payload);
      notify();
    },
    whenPending: async () => {
      if (buffered.length > 0) return;
      await new Promise<void>((resolve) => waiters.push(resolve));
    },
    claimSessionHooks: async () => {},
  };
}

function createTimers() {
  const scheduled: Array<{ readonly at: number; resolve: () => void }> = [];
  const until = vi.fn(
    (at: number) => new Promise<void>((resolve) => scheduled.push({ at, resolve })),
  );
  return {
    scheduled,
    until,
    fire(at: number) {
      const index = scheduled.findIndex((entry) => entry.at === at);
      if (index === -1) throw new Error(`No timer scheduled at ${String(at)}`);
      const [entry] = scheduled.splice(index, 1);
      entry!.resolve();
    },
  };
}

function withCache(
  base: ReturnType<typeof createTestSessionState>,
  cache: PromptCacheState | undefined,
) {
  return {
    ...base,
    snapshot: {
      session: {
        ...base.snapshot.session,
        state: promptCacheState.write(base.snapshot.session.state, cache),
      },
    },
  };
}

function withSleepRun(base: ReturnType<typeof createTestSessionState>) {
  return {
    ...base,
    snapshot: {
      session: registerWorkflowToolRun(base.snapshot.session, {
        address: { hookToken: "sleep-hook", runId: "run_1" },
        callId: "sleep_1",
        origin: { stepIndex: 0, turnId: "turn_1" },
        toolName: "sleep",
      }),
    },
  };
}

const SLEEP_OUTCOME: SessionInboxPayload = {
  from: {
    callId: "sleep_1",
    input: { seconds: 600 },
    runId: "run_1",
    sequence: 1,
    stepIndex: 0,
    toolName: "sleep",
    turnId: "turn_1",
  },
  kind: "outcome",
  result: { status: "completed", output: { waitedSeconds: 600 } },
};

function baseHost(
  runTurnStep: (input: TurnStepInput) => Promise<DurableStepResult>,
  until: SessionTurnHost["until"],
): SessionTurnHost {
  return {
    applyRunMessages: vi.fn((input) =>
      withSessionStateDelta(input, async () => ({
        cancelled: false,
        serializedContext: input.serializedContext,
        sessionState: input.sessionState,
      })),
    ),
    dispatchRuns: vi.fn((input) =>
      withSessionStateDelta(input, async () => ({
        pending: { executing: [], refused: [], started: [] },
        results: [],
        serializedContext: input.serializedContext,
        sessionState: input.sessionState,
      })),
    ),
    runTurnStep: vi.fn((input: TurnStepInput) =>
      withSessionStateDelta(input, () => runTurnStep(input)),
    ),
    until,
  };
}

describe("SessionExecution runtime prompt-cache keepalive", () => {
  it("refreshes the cache during non-task_wait blocking calls and stops when model state clears it", async () => {
    const inbox = createInbox();
    const timers = createTimers();
    const startAt = 1_700_000_000_000;
    const initialCache: PromptCacheState = {
      cachedAtMs: startAt,
      modelId: "anthropic/claude-opus-5.5",
      prefixMessageCount: 2,
      provider: "anthropic",
      refreshes: 0,
      ttl: "5m",
    };
    const initialState = createTestSessionState({}, { sequence: 1, turnId: "turn_1" });
    const pausedState = withSleepRun(withCache(initialState, initialCache));
    const cursor = new SessionStateCursor({
      history: [],
      inbox,
      serializedContext: {},
      sessionState: initialState,
      sessionWritable: new WritableStream(),
    });

    const controls: Array<string | undefined> = [];
    let stepCalls = 0;
    const host = baseHost(async (input) => {
      controls.push(input.input?.control);
      if (input.input?.control === "refresh-prompt-cache") {
        const current = promptCacheState.read(input.sessionState.snapshot.session.state)!;
        const nextCache =
          current.refreshes === 0
            ? { ...current, cachedAtMs: startAt + 240_000, refreshes: 1 }
            : undefined;
        return {
          action: "parked",
          history: input.history,
          serializedContext: input.serializedContext,
          sessionState: withCache(input.sessionState, nextCache),
        };
      }
      stepCalls += 1;
      return stepCalls === 1
        ? {
            action: "paused",
            callIds: ["sleep_1"],
            dispatch: true,
            history: input.history,
            on: "calls",
            serializedContext: input.serializedContext,
            sessionState: pausedState,
            taskToolCalls: [],
          }
        : {
            action: "done",
            history: input.history,
            output: "done",
            serializedContext: input.serializedContext,
            sessionState: withCache(input.sessionState, undefined),
          };
    }, timers.until);

    const execution = new SessionExecution({
      cursor,
      host,
      inbox,
      queue: new SessionInputQueue([]),
      sessionId: "test-session",
    });

    const turnPromise = execution.runTurn(undefined);
    await vi.waitFor(() => expect(timers.scheduled.map((t) => t.at)).toEqual([startAt + 240_000]));

    timers.fire(startAt + 240_000);
    await vi.waitFor(() => expect(timers.scheduled.map((t) => t.at)).toEqual([startAt + 480_000]));

    timers.fire(startAt + 480_000);
    await vi.waitFor(() =>
      expect(controls).toEqual([undefined, "refresh-prompt-cache", "refresh-prompt-cache"]),
    );
    expect(timers.scheduled).toEqual([]);

    inbox.push(SLEEP_OUTCOME);

    const outcome = await turnPromise;
    expect(outcome.kind).toBe("done");
  });

  it("refreshes the cache during implicit task holds (paused.on === 'tasks')", async () => {
    const inbox = createInbox();
    const timers = createTimers();
    const startAt = 1_700_000_000_000;
    const baseState = createTestSessionState({}, { sequence: 1, turnId: "turn_1" });
    const withTask = {
      ...baseState,
      snapshot: {
        session: writeTaskTable(
          {
            ...baseState.snapshot.session,
            state: promptCacheState.write(baseState.snapshot.session.state, {
              cachedAtMs: startAt,
              modelId: "anthropic/claude-opus-5.5",
              prefixMessageCount: 1,
              provider: "anthropic",
              refreshes: 0,
              ttl: "5m",
            }),
          },
          createTask(readTaskTable(undefined), {
            callId: "bg_1",
            kind: "tool",
            name: "worker",
            resumable: false,
            turnId: "turn_1",
          }).table,
        ),
      },
    };
    const cursor = new SessionStateCursor({
      history: [],
      inbox,
      serializedContext: {},
      sessionState: baseState,
      sessionWritable: new WritableStream(),
    });

    const controls: Array<string | undefined> = [];
    const host = baseHost(async (input) => {
      controls.push(input.input?.control);
      if (input.input?.control === "refresh-prompt-cache") {
        const current = promptCacheState.read(input.sessionState.snapshot.session.state)!;
        return {
          action: "parked",
          history: input.history,
          serializedContext: input.serializedContext,
          sessionState: withCache(input.sessionState, {
            ...current,
            cachedAtMs: startAt + 240_000,
            refreshes: current.refreshes + 1,
          }),
        };
      }
      return {
        action: "paused",
        history: input.history,
        on: "tasks",
        serializedContext: input.serializedContext,
        sessionState: withTask,
        taskIds: ["task_1"],
      };
    }, timers.until);

    const execution = new SessionExecution({
      cursor,
      host,
      inbox,
      queue: new SessionInputQueue([]),
      sessionId: "test-session",
    });

    const turnPromise = execution.runTurn(undefined);
    await vi.waitFor(() => expect(timers.scheduled.map((t) => t.at)).toEqual([startAt + 240_000]));

    timers.fire(startAt + 240_000);
    await vi.waitFor(() => expect(timers.scheduled.map((t) => t.at)).toEqual([startAt + 480_000]));
    expect(controls).toEqual([undefined, "refresh-prompt-cache"]);

    inbox.push({
      deliveryId: "cancel_1",
      kind: "cancel",
    });
    const outcome = await turnPromise;
    expect(outcome.kind).toBe("park");
  });

  it("does not schedule keepalive timers while paused on human interaction", async () => {
    const inbox = createInbox();
    const timers = createTimers();
    const startAt = 1_700_000_000_000;
    const baseState = createTestSessionState({}, { sequence: 1, turnId: "turn_1" });
    const pausedState = withCache(baseState, {
      cachedAtMs: startAt,
      modelId: "anthropic/claude-opus-5.5",
      prefixMessageCount: 1,
      provider: "anthropic",
      refreshes: 0,
      ttl: "5m",
    });
    const cursor = new SessionStateCursor({
      history: [],
      inbox,
      serializedContext: {},
      sessionState: baseState,
      sessionWritable: new WritableStream(),
    });

    const host = baseHost(
      async (input) => ({
        action: "paused",
        attemptIds: [],
        history: input.history,
        on: "interaction",
        requestIds: ["req_1"],
        serializedContext: input.serializedContext,
        sessionState: pausedState,
      }),
      timers.until,
    );

    const execution = new SessionExecution({
      capabilities: { requestInput: true },
      cursor,
      host,
      inbox,
      queue: new SessionInputQueue([]),
      sessionId: "test-session",
    });

    const turnPromise = execution.runTurn(undefined);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(timers.until).not.toHaveBeenCalled();

    inbox.push({
      deliveryId: "cancel_1",
      kind: "cancel",
    });
    const outcome = await turnPromise;
    expect(outcome.kind).toBe("park");
  });

  it("disables keepalive for the current pause without failing the turn when a refresh step throws", async () => {
    const inbox = createInbox();
    const timers = createTimers();
    const startAt = 1_700_000_000_000;
    const baseState = createTestSessionState({}, { sequence: 1, turnId: "turn_1" });
    const pausedState = withSleepRun(
      withCache(baseState, {
        cachedAtMs: startAt,
        modelId: "anthropic/claude-opus-5.5",
        prefixMessageCount: 1,
        provider: "anthropic",
        refreshes: 0,
        ttl: "5m",
      }),
    );
    const cursor = new SessionStateCursor({
      history: [],
      inbox,
      serializedContext: {},
      sessionState: baseState,
      sessionWritable: new WritableStream(),
    });

    let stepCalls = 0;
    const host = baseHost(async (input) => {
      if (input.input?.control === "refresh-prompt-cache") {
        throw new Error("step crashed");
      }
      stepCalls += 1;
      return stepCalls === 1
        ? {
            action: "paused",
            callIds: ["sleep_1"],
            dispatch: true,
            history: input.history,
            on: "calls",
            serializedContext: input.serializedContext,
            sessionState: pausedState,
            taskToolCalls: [],
          }
        : {
            action: "done",
            history: input.history,
            output: "still succeeded",
            serializedContext: input.serializedContext,
            sessionState: withCache(input.sessionState, undefined),
          };
    }, timers.until);

    const execution = new SessionExecution({
      cursor,
      host,
      inbox,
      queue: new SessionInputQueue([]),
      sessionId: "test-session",
    });

    const turnPromise = execution.runTurn(undefined);
    await vi.waitFor(() => expect(timers.scheduled.map((t) => t.at)).toEqual([startAt + 240_000]));

    timers.fire(startAt + 240_000);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(timers.scheduled).toEqual([]);

    inbox.push(SLEEP_OUTCOME);

    const outcome = await turnPromise;
    expect(outcome.kind).toBe("done");
  });
});
