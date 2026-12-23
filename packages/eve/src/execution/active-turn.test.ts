import { describe, expect, it, vi } from "vitest";

import { createV26HistoryReader } from "#backcompat/v26/history.js";
import { bindChannelSessionOperations } from "#channel/channel-operations.js";
import { createSession } from "#channel/session.js";
import type { Runtime } from "#channel/types.js";
import type { Session } from "#shared/session.js";
import { writeTurnState, type TurnState } from "#harness/session-machine/state.js";
import { SESSION_PROJECTION_STATE_KEY } from "#harness/session-machine/view.js";
import { projectActiveTurnFromRecord } from "#hosts/fenced/active-turn.js";
import { createInitialSessionRecord, type SessionRecord } from "#hosts/fenced/session-record.js";
import {
  ACTIVE_TURN_EXPANDED_TAIL_LINES,
  ACTIVE_TURN_INITIAL_TAIL_LINES,
  foldActiveTurnTail,
  readActiveTurnFromStream,
} from "#execution/active-turn-tail.js";
import type { CommitLine, Principal, StoredLine } from "#protocol/session-events/envelope.js";
import type { Fact } from "#protocol/session-events/facts.js";
import { foldLines } from "#protocol/session-projection/fold.js";
import { initialSessionProjection } from "#protocol/session-projection.js";
import type { SessionAuthContext } from "#shared/session-types.js";

const ALICE_AUTH: SessionAuthContext = {
  attributes: {
    action_token: "secret-alice-action-token",
    email: "alice@example.com",
    secret_header: "never-leak",
  },
  authenticator: "slack-webhook",
  issuer: "slack:T01",
  principalId: "slack:T01:U_ALICE",
  principalType: "user",
  subject: "sub_alice",
};

const BOB_AUTH: SessionAuthContext = {
  attributes: {
    action_token: "secret-bob-action-token",
    email: "bob@example.com",
  },
  authenticator: "slack-webhook",
  issuer: "slack:T01",
  principalId: "slack:T01:U_BOB",
  principalType: "user",
  subject: "sub_bob",
};

const CAROL_AUTH: SessionAuthContext = {
  attributes: {
    action_token: "secret-carol-action-token",
  },
  authenticator: "slack-webhook",
  issuer: "slack:T01",
  principalId: "slack:T01:U_CAROL",
  principalType: "user",
};

const ANON_AUTH: SessionAuthContext = {
  attributes: {},
  authenticator: "anonymous",
  principalId: "anon",
  principalType: "anonymous",
};

const ALICE_PRINCIPAL: Principal = {
  id: "slack:T01:U_ALICE",
  issuer: "slack:T01",
  type: "user",
};

const BOB_PRINCIPAL: Principal = {
  id: "slack:T01:U_BOB",
  issuer: "slack:T01",
  type: "user",
};

const CAROL_PRINCIPAL: Principal = {
  id: "slack:T01:U_CAROL",
  issuer: "slack:T01",
  type: "user",
};

function commit(facts: readonly Fact[], at = "2026-12-21T00:00:00.000Z"): CommitLine<Fact> {
  return { at, facts };
}

function recordFromLines(
  lines: readonly StoredLine[],
  overrides: Partial<SessionRecord> & { readonly turnState?: TurnState } = {},
): SessionRecord {
  const { turnState, ...recordOverrides } = overrides;
  const projection = initialSessionProjection();
  foldLines(projection.view, lines, 0);
  let state: Record<string, unknown> = { [SESSION_PROJECTION_STATE_KEY]: projection };
  if (turnState !== undefined) {
    state = writeTurnState({ state }, turnState).state ?? state;
  }
  return {
    ...createInitialSessionRecord("sess_1", 1_000),
    state,
    ...recordOverrides,
  };
}

describe("projectActiveTurnFromRecord", () => {
  it("returns idle for missing, ended, closed, and settled sessions", () => {
    expect(projectActiveTurnFromRecord(undefined)).toEqual({ status: "idle" });

    const settledRecord = recordFromLines([
      commit([
        { data: {}, type: "session.started" },
        { data: { deliveryId: "d1", principal: ALICE_PRINCIPAL }, type: "delivery.admitted" },
        {
          data: { cause: { deliveryId: "d1" }, follows: null, turnId: "turn_0" },
          type: "turn.started",
        },
        { data: { outcome: "completed", turnId: "turn_0" }, type: "turn.settled" },
      ]),
    ]);
    expect(projectActiveTurnFromRecord(settledRecord)).toEqual({ status: "idle" });

    const endedRecord = recordFromLines([
      commit([
        { data: {}, type: "session.started" },
        {
          data: { cause: { policy: "system" }, follows: null, turnId: "turn_0" },
          type: "turn.started",
        },
        { data: { outcome: "completed" }, type: "session.ended" },
      ]),
    ]);
    expect(projectActiveTurnFromRecord(endedRecord)).toEqual({ status: "idle" });

    const closedRecord = recordFromLines(
      [
        commit([
          { data: {}, type: "session.started" },
          {
            data: { cause: { policy: "system" }, follows: null, turnId: "turn_0" },
            type: "turn.started",
          },
        ]),
      ],
      { linesClosed: true },
    );
    expect(projectActiveTurnFromRecord(closedRecord)).toEqual({ status: "idle" });
  });

  it("projects running turn with token-free caller and cross-principal steeredBy", () => {
    const record = recordFromLines(
      [
        commit([
          { data: {}, type: "session.started" },
          { data: { deliveryId: "d1", principal: ALICE_PRINCIPAL }, type: "delivery.admitted" },
          {
            data: { cause: { deliveryId: "d1" }, follows: null, turnId: "turn_0" },
            type: "turn.started",
          },
          { data: { owner: { turnId: "turn_0" }, runId: "run_0" }, type: "model.requested" },
        ]),
      ],
      {
        auth: {
          current: ALICE_AUTH,
          initiator: ALICE_AUTH,
          steeredBy: [BOB_AUTH, CAROL_AUTH, BOB_AUTH, ALICE_AUTH, ANON_AUTH],
        },
      },
    );

    const snapshot = projectActiveTurnFromRecord(record);
    expect(snapshot).toEqual({
      caller: ALICE_PRINCIPAL,
      status: "running",
      steeredBy: [BOB_PRINCIPAL, CAROL_PRINCIPAL],
      turnId: "turn_0",
    });

    const serialized = JSON.stringify(snapshot);
    expect(serialized).not.toContain("secret-alice-action-token");
    expect(serialized).not.toContain("secret-bob-action-token");
    expect(serialized).not.toContain("secret-carol-action-token");
    expect(serialized).not.toContain("never-leak");
    expect(serialized).not.toContain("alice@example.com");
    expect(serialized).not.toContain("slack-webhook");
  });

  it("reports running when an active lease holds a pending turn before first checkpoint", () => {
    const record: SessionRecord = {
      ...createInitialSessionRecord("sess_pre", 1_000),
      leaseExpiresAt: 5_000,
      ownerId: "owner_1",
      pendingInputs: [{ auth: ALICE_AUTH, message: "secret private prompt" }],
    };

    const snapshot = projectActiveTurnFromRecord(record, 2_000);
    expect(snapshot).toEqual({
      caller: ALICE_PRINCIPAL,
      status: "running",
      turnId: "turn_0",
    });
    expect(JSON.stringify(snapshot)).not.toContain("secret private prompt");
    expect(JSON.stringify(snapshot)).not.toContain("secret-alice-action-token");

    expect(projectActiveTurnFromRecord(record, 6_000)).toEqual({ status: "idle" });
  });

  it("projects paused waits for approval, question, sign_in, and working detached tasks without leaking inputs", () => {
    const lines = [
      commit([
        { data: {}, type: "session.started" },
        { data: { deliveryId: "d1", principal: ALICE_PRINCIPAL }, type: "delivery.admitted" },
        {
          data: { cause: { deliveryId: "d1" }, follows: null, turnId: "turn_0" },
          type: "turn.started",
        },
        { data: { owner: { turnId: "turn_0" }, runId: "run_0" }, type: "model.requested" },
        {
          data: {
            callId: "c_bash",
            capability: { kind: "tool", label: "Running test suite", name: "bash" },
            input: { command: "echo SECRET_CMD_INPUT" },
            owner: { runId: "run_0" },
          },
          scope: { runId: "run_0", turnId: "turn_0" },
          type: "call.requested",
        },
        {
          data: {
            callId: "c_bash",
            taskId: "task_bash_1",
          },
          scope: { runId: "run_0", turnId: "turn_0" },
          type: "call.started",
        },
        {
          data: {
            kind: "tool",
            name: "bash",
            startedBy: { callId: "c_bash" },
            taskId: "task_bash_1",
          },
          scope: { turnId: "turn_0" },
          type: "task.started",
        },
        {
          data: {
            callId: "c_bash",
            outcome: "completed",
            output: { stdout: "SECRET_TOOL_OUTPUT" },
          },
          scope: { runId: "run_0", turnId: "turn_0" },
          type: "call.settled",
        },
        { data: { outcome: "completed", runId: "run_0" }, type: "model.settled" },
        {
          data: {
            interactionId: "i_app",
            request: { kind: "approval", prompt: "Approve deploy?" },
            subject: { turnId: "turn_0" },
          },
          scope: { turnId: "turn_0" },
          type: "interaction.opened",
        },
        {
          data: {
            interactionId: "i_q",
            request: { kind: "question", prompt: "Which region?" },
            subject: { turnId: "turn_0" },
          },
          scope: { turnId: "turn_0" },
          type: "interaction.opened",
        },
        {
          data: {
            interactionId: "i_si",
            request: { kind: "sign-in", prompt: "Sign in to GitHub" },
            subject: { turnId: "turn_0" },
          },
          scope: { turnId: "turn_0" },
          type: "interaction.opened",
        },
      ]),
    ];

    const record = recordFromLines(lines, {
      auth: { current: ALICE_AUTH, initiator: ALICE_AUTH },
      turnState: {
        batches: [],
        detached: [
          {
            callId: "c_bash",
            detached: true,
            kind: "builtin-durable",
            onSteer: "keep",
            state: { secretJournal: "SECRET_JOURNAL_STATE" },
            task: {
              holdsTurn: true,
              status: "working",
              taskId: "task_bash_1",
              taskKind: "tool",
              toolName: "bash",
            },
            version: 1,
          },
          {
            callId: "c_idle",
            detached: true,
            kind: "builtin-durable",
            onSteer: "keep",
            state: null,
            task: {
              holdsTurn: false,
              keepTaskOpen: true,
              status: "idle",
              taskId: "task_idle_1",
              taskKind: "tool",
              toolName: "bash",
            },
            version: 1,
          },
        ],
        remembered: {},
      },
    });

    const snapshot = projectActiveTurnFromRecord(record);
    expect(snapshot).toEqual({
      caller: ALICE_PRINCIPAL,
      status: "paused",
      turnId: "turn_0",
      waitingOn: ["approval", "question", "sign_in", "tasks"],
      workingTasks: [{ id: "task_bash_1", label: "Running test suite", tool: "bash" }],
    });

    const serialized = JSON.stringify(snapshot);
    expect(serialized).not.toContain("SECRET_CMD_INPUT");
    expect(serialized).not.toContain("SECRET_TOOL_OUTPUT");
    expect(serialized).not.toContain("SECRET_JOURNAL_STATE");
    expect(serialized).not.toContain("task_idle_1");
  });

  it("maps anonymous and null callers to null", () => {
    const anonRecord = recordFromLines(
      [
        commit([
          { data: {}, type: "session.started" },
          {
            data: { cause: { policy: "system" }, follows: null, turnId: "turn_0" },
            type: "turn.started",
          },
        ]),
      ],
      { auth: { current: ANON_AUTH, initiator: ANON_AUTH } },
    );
    expect(projectActiveTurnFromRecord(anonRecord)).toEqual({
      caller: null,
      status: "running",
      turnId: "turn_0",
    });
  });

  it("reports running with no waitingOn in both record projection and stream fold for a foreground continuation wait", () => {
    const lines: StoredLine[] = [
      commit([
        { data: {}, type: "session.started" },
        { data: { deliveryId: "d1", principal: ALICE_PRINCIPAL }, type: "delivery.admitted" },
        {
          data: { cause: { deliveryId: "d1" }, follows: null, turnId: "turn_0" },
          type: "turn.started",
        },
        { data: { owner: { turnId: "turn_0" }, runId: "run_0" }, type: "model.requested" },
        {
          data: {
            callId: "c_sleep",
            capability: { kind: "tool", name: "sleep" },
            input: { seconds: 10 },
            owner: { runId: "run_0" },
          },
          scope: { runId: "run_0", turnId: "turn_0" },
          type: "call.requested",
        },
        {
          data: { callId: "c_sleep" },
          scope: { runId: "run_0", turnId: "turn_0" },
          type: "call.started",
        },
        { data: { outcome: "completed", runId: "run_0" }, type: "model.settled" },
      ]),
    ];

    const record = recordFromLines(lines, {
      auth: { current: ALICE_AUTH, initiator: ALICE_AUTH },
      turnState: {
        batches: [
          {
            assistant: [],
            key: { sequence: 0, stepIndex: 0, turnId: "turn_0" },
            work: {
              c_sleep: {
                call: { input: { seconds: 10 }, toolName: "sleep" },
                phase: {
                  driver: {
                    kind: "builtin-durable",
                    onSteer: "keep",
                    state: null,
                    version: 1,
                    waiting: { wakeAt: Date.now() + 10_000 },
                  },
                  kind: "running_driver",
                },
              },
            },
          },
        ],
        remembered: {},
      },
    });

    const expected = {
      caller: ALICE_PRINCIPAL,
      status: "running",
      turnId: "turn_0",
    };

    const fromRecord = projectActiveTurnFromRecord(record);
    const fromTail = foldActiveTurnTail(lines, { startIndex: 0 }).snapshot;

    expect(fromRecord).toEqual(expected);
    expect(fromRecord.waitingOn).toBeUndefined();
    expect(fromTail).toEqual(expected);
    expect(fromTail.waitingOn).toBeUndefined();
  });
});

describe("foldActiveTurnTail and readActiveTurnFromStream", () => {
  it("folds running, steeredBy, paused interactions, working tasks, and settled turns", () => {
    const activeLines: StoredLine[] = [
      commit([
        { data: {}, type: "session.started" },
        { data: { deliveryId: "d_alice", principal: ALICE_PRINCIPAL }, type: "delivery.admitted" },
        {
          data: { cause: { deliveryId: "d_alice" }, follows: null, turnId: "turn_0" },
          type: "turn.started",
        },
        {
          data: {
            deliveryId: "d_alice",
            parts: [{ kind: "text", text: "Private msg" }],
            turnId: "turn_0",
          },
          type: "delivery.consumed",
        },
        { data: { owner: { turnId: "turn_0" }, runId: "run_0" }, type: "model.requested" },
        {
          data: {
            callId: "c1",
            capability: { kind: "tool", label: "Build project", name: "bash" },
            input: { command: "SECRET_BUILD_CMD" },
            owner: { runId: "run_0" },
          },
          scope: { runId: "run_0", turnId: "turn_0" },
          type: "call.requested",
        },
        {
          data: { callId: "c1", taskId: "task_1" },
          scope: { turnId: "turn_0" },
          type: "call.started",
        },
        {
          data: { kind: "tool", name: "bash", startedBy: { callId: "c1" }, taskId: "task_1" },
          scope: { turnId: "turn_0" },
          type: "task.started",
        },
        { data: { outcome: "completed", runId: "run_0" }, type: "model.settled" },
      ]),
      commit([
        { data: { deliveryId: "d_bob", principal: BOB_PRINCIPAL }, type: "delivery.admitted" },
        {
          data: {
            deliveryId: "d_bob",
            parts: [{ kind: "text", text: "Steer 1" }],
            turnId: "turn_0",
          },
          type: "delivery.consumed",
        },
        { data: { deliveryId: "d_carol", principal: CAROL_PRINCIPAL }, type: "delivery.admitted" },
        {
          data: {
            deliveryId: "d_carol",
            parts: [{ kind: "text", text: "Steer 2" }],
            turnId: "turn_0",
          },
          type: "delivery.consumed",
        },
        {
          data: {
            interactionId: "i_1",
            request: { kind: "approval", prompt: "Allow?" },
            subject: { turnId: "turn_0" },
          },
          scope: { turnId: "turn_0" },
          type: "interaction.opened",
        },
        {
          data: { awaiting: [{ interactionId: "i_1" }], turnId: "turn_0" },
          type: "turn.paused",
        },
      ]),
    ];

    const folded = foldActiveTurnTail(activeLines, { startIndex: 0 });
    expect(folded.needsStepBack).toBe(false);
    expect(folded.snapshot).toEqual({
      caller: ALICE_PRINCIPAL,
      status: "paused",
      steeredBy: [BOB_PRINCIPAL, CAROL_PRINCIPAL],
      turnId: "turn_0",
      waitingOn: ["approval", "tasks"],
      workingTasks: [{ id: "task_1", label: "Build project", tool: "bash" }],
    });
    expect(JSON.stringify(folded.snapshot)).not.toContain("SECRET_BUILD_CMD");
    expect(JSON.stringify(folded.snapshot)).not.toContain("Private msg");

    const afterSettle = foldActiveTurnTail(
      [
        ...activeLines,
        commit([
          {
            data: { interactionId: "i_1", outcome: "accepted" },
            scope: { turnId: "turn_0" },
            type: "interaction.settled",
          },
          {
            data: { outcome: "completed", taskId: "task_1" },
            scope: { turnId: "turn_0" },
            type: "task.ended",
          },
          { data: { outcome: "completed", turnId: "turn_0" }, type: "turn.settled" },
        ]),
      ],
      { startIndex: 0 },
    );
    expect(afterSettle.needsStepBack).toBe(false);
    expect(afterSettle.snapshot).toEqual({ status: "idle" });
  });

  it("returns idle without reading lines when stream is empty or closed", async () => {
    const readLines = vi.fn();
    expect(
      await readActiveTurnFromStream({
        getTailInfo: async () => ({ tailIndex: -1 }),
        readLines,
      }),
    ).toEqual({ status: "idle" });
    expect(
      await readActiveTurnFromStream({
        getTailInfo: async () => ({ closed: true, tailIndex: 10 }),
        readLines,
      }),
    ).toEqual({ status: "idle" });
    expect(readLines).not.toHaveBeenCalled();
  });

  it("steps back once from 64 to 512 lines when turn.started precedes the initial window", async () => {
    const stream: StoredLine[] = [
      commit([
        { data: {}, type: "session.started" },
        { data: { deliveryId: "d1", principal: ALICE_PRINCIPAL }, type: "delivery.admitted" },
        {
          data: { cause: { deliveryId: "d1" }, follows: null, turnId: "turn_0" },
          type: "turn.started",
        },
      ]),
    ];
    for (let i = 1; i <= 100; i += 1) {
      stream.push(
        commit([
          {
            data: { kind: "step", value: i },
            scope: { turnId: "turn_0" },
            type: "data.emitted",
          },
        ]),
      );
    }

    const tailIndex = stream.length - 1;
    const reads: (readonly [number, number])[] = [];
    const snapshot = await readActiveTurnFromStream({
      getTailInfo: async () => ({ tailIndex }),
      readLines: async (startIndex, endIndex) => {
        reads.push([startIndex, endIndex]);
        return stream.slice(startIndex, endIndex + 1);
      },
    });

    expect(reads).toEqual([
      [tailIndex - ACTIVE_TURN_INITIAL_TAIL_LINES, tailIndex],
      [Math.max(0, tailIndex - ACTIVE_TURN_EXPANDED_TAIL_LINES), tailIndex],
    ]);
    expect(snapshot).toEqual({
      caller: ALICE_PRINCIPAL,
      status: "running",
      turnId: "turn_0",
    });
    expect(snapshot.truncated).toBeUndefined();
  });

  it("marks truncated with caller undefined when turn.started precedes the 512-line window", async () => {
    const stream: StoredLine[] = [
      commit([
        { data: {}, type: "session.started" },
        { data: { deliveryId: "d1", principal: ALICE_PRINCIPAL }, type: "delivery.admitted" },
        {
          data: { cause: { deliveryId: "d1" }, follows: null, turnId: "turn_0" },
          type: "turn.started",
        },
      ]),
    ];
    for (let i = 1; i <= 600; i += 1) {
      stream.push(
        commit([
          {
            data: { kind: "step", value: i },
            scope: { turnId: "turn_0" },
            type: "data.emitted",
          },
        ]),
      );
    }
    stream.push(
      commit([
        {
          data: {
            interactionId: "i_late",
            request: { kind: "question", prompt: "Still need info?" },
            subject: { turnId: "turn_0" },
          },
          scope: { turnId: "turn_0" },
          type: "interaction.opened",
        },
      ]),
    );

    const tailIndex = stream.length - 1;
    const reads: (readonly [number, number])[] = [];
    const snapshot = await readActiveTurnFromStream({
      getTailInfo: async () => ({ tailIndex }),
      readLines: async (startIndex, endIndex) => {
        reads.push([startIndex, endIndex]);
        return stream.slice(startIndex, endIndex + 1);
      },
    });

    expect(reads).toEqual([
      [tailIndex - ACTIVE_TURN_INITIAL_TAIL_LINES, tailIndex],
      [tailIndex - ACTIVE_TURN_EXPANDED_TAIL_LINES, tailIndex],
    ]);
    expect(snapshot).toEqual({
      status: "paused",
      truncated: true,
      turnId: "turn_0",
      waitingOn: ["question"],
    });
    expect(snapshot.caller).toBeUndefined();
    expect("caller" in snapshot).toBe(false);
  });

  it("steps back to recover delivery.admitted when a queued delivery was admitted before the 64-line window", async () => {
    const stream: StoredLine[] = [
      commit([
        { data: {}, type: "session.started" },
        { data: { deliveryId: "d0", principal: ALICE_PRINCIPAL }, type: "delivery.admitted" },
        {
          data: { cause: { deliveryId: "d0" }, follows: null, turnId: "turn_0" },
          type: "turn.started",
        },
        { data: { deliveryId: "d_queued", principal: BOB_PRINCIPAL }, type: "delivery.admitted" },
      ]),
    ];
    for (let i = 1; i <= 80; i += 1) {
      stream.push(
        commit([
          {
            data: { kind: "step", value: i },
            scope: { turnId: "turn_0" },
            type: "data.emitted",
          },
        ]),
      );
    }
    stream.push(
      commit([
        { data: { outcome: "completed", turnId: "turn_0" }, type: "turn.settled" },
        {
          data: { cause: { deliveryId: "d_queued" }, follows: "turn_0", turnId: "turn_1" },
          type: "turn.started",
        },
      ]),
    );

    const tailIndex = stream.length - 1;
    const reads: (readonly [number, number])[] = [];
    const snapshot = await readActiveTurnFromStream({
      getTailInfo: async () => ({ tailIndex }),
      readLines: async (startIndex, endIndex) => {
        reads.push([startIndex, endIndex]);
        return stream.slice(startIndex, endIndex + 1);
      },
    });

    expect(reads).toHaveLength(2);
    expect(snapshot).toEqual({
      caller: BOB_PRINCIPAL,
      status: "running",
      turnId: "turn_1",
    });
  });
});

describe("bindChannelSessionOperations.activeTurn", () => {
  it("returns undefined without creating a session when none owns the conversation, and delegates to session.getTurnState() otherwise", async () => {
    const create = vi.fn();
    const send = vi.fn();
    const from = vi.fn(() => ({ create, send }));
    let currentSession: Session | undefined;
    const ops = bindChannelSessionOperations({
      address: "C01:T01",
      defaultAuth: ALICE_AUTH,
      from: from as never,
      resolveSession: async () => currentSession,
      state: undefined,
    });

    expect(await ops.activeTurn()).toBeUndefined();
    expect(create).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();

    const getTurnState = vi.fn().mockResolvedValue({
      caller: ALICE_PRINCIPAL,
      status: "running",
      turnId: "turn_0",
    });
    const runtime: Runtime = {
      createSession: vi.fn(),
      dispatchContinuation: vi.fn(),
      dispatchSession: vi.fn(),
      getEventStream: vi.fn(),
      getLineStream: vi.fn(),
      getStreamTailIndex: vi.fn(),
      getTurnState,
      resolveContinuation: vi.fn(),
    };
    currentSession = createSession("sess_1", runtime);

    expect(await ops.activeTurn()).toEqual({
      caller: ALICE_PRINCIPAL,
      status: "running",
      turnId: "turn_0",
    });
    expect(getTurnState).toHaveBeenCalledWith("sess_1");
    expect(create).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  });

  it("clears steeredBy when the original caller follows up after another principal steers", () => {
    const lines: StoredLine[] = [
      commit([
        { data: {}, type: "session.started" },
        { data: { deliveryId: "d1", principal: ALICE_PRINCIPAL }, type: "delivery.admitted" },
        {
          data: { cause: { deliveryId: "d1" }, follows: null, turnId: "turn_0" },
          type: "turn.started",
        },
        { data: { deliveryId: "d2", principal: BOB_PRINCIPAL }, type: "delivery.admitted" },
        {
          data: { deliveryId: "d2", parts: [{ kind: "text", text: "wait" }], turnId: "turn_0" },
          type: "delivery.consumed",
        },
      ]),
    ];

    expect(foldActiveTurnTail(lines, { startIndex: 0 }).snapshot.steeredBy).toEqual([
      BOB_PRINCIPAL,
    ]);

    lines.push(
      commit([
        { data: { deliveryId: "d3", principal: ALICE_PRINCIPAL }, type: "delivery.admitted" },
        {
          data: {
            deliveryId: "d3",
            parts: [{ kind: "text", text: "continue" }],
            turnId: "turn_0",
          },
          type: "delivery.consumed",
        },
      ]),
    );

    expect(foldActiveTurnTail(lines, { startIndex: 0 }).snapshot.steeredBy).toBeUndefined();
  });

  it("reports running and truncated when progress-only tail lines fill both read windows", async () => {
    const stream: StoredLine[] = [
      commit([
        { data: {}, type: "session.started" },
        { data: { deliveryId: "d1", principal: ALICE_PRINCIPAL }, type: "delivery.admitted" },
        {
          data: { cause: { deliveryId: "d1" }, follows: null, turnId: "turn_0" },
          type: "turn.started",
        },
        { data: { owner: { turnId: "turn_0" }, runId: "run_0" }, type: "model.requested" },
      ]),
    ];
    for (let i = 0; i < ACTIVE_TURN_EXPANDED_TAIL_LINES + 20; i += 1) {
      stream.push({
        progress: {
          data: { delta: `chunk-${i}`, kind: "text", partId: "run_0.0" },
          scope: { runId: "run_0", turnId: "turn_0" },
          type: "content.delta",
        },
      });
    }

    const tailIndex = stream.length - 1;
    const snapshot = await readActiveTurnFromStream({
      getTailInfo: async () => ({ tailIndex }),
      readLines: async (startIndex, endIndex) => stream.slice(startIndex, endIndex + 1),
    });

    expect(snapshot).toEqual({
      status: "running",
      truncated: true,
      turnId: "turn_0",
    });
  });

  it("reports running when an open question coexists with runnable queued work", () => {
    const lines: StoredLine[] = [
      commit([
        { data: {}, type: "session.started" },
        { data: { deliveryId: "d1", principal: ALICE_PRINCIPAL }, type: "delivery.admitted" },
        {
          data: { cause: { deliveryId: "d1" }, follows: null, turnId: "turn_0" },
          type: "turn.started",
        },
        {
          data: {
            interactionId: "i_q1",
            request: { kind: "question", prompt: "Which region?" },
            subject: { turnId: "turn_0" },
          },
          scope: { turnId: "turn_0" },
          type: "interaction.opened",
        },
      ]),
    ];

    const record = recordFromLines(lines, {
      auth: { current: ALICE_AUTH, initiator: ALICE_AUTH },
      hasRunnableWork: true,
    });

    expect(projectActiveTurnFromRecord(record)).toEqual({
      caller: ALICE_PRINCIPAL,
      status: "running",
      turnId: "turn_0",
      waitingOn: ["question"],
    });
  });

  it("excludes an earlier turn's surviving holdsTurn false detached task from a later turn's snapshot", () => {
    const lines: StoredLine[] = [
      commit([
        { data: {}, type: "session.started" },
        { data: { deliveryId: "d1", principal: ALICE_PRINCIPAL }, type: "delivery.admitted" },
        {
          data: { cause: { deliveryId: "d1" }, follows: null, turnId: "turn_0" },
          type: "turn.started",
        },
        { data: { owner: { turnId: "turn_0" }, runId: "run_0" }, type: "model.requested" },
        {
          data: {
            callId: "c_old_bg",
            capability: { kind: "tool", name: "old_daemon" },
            input: {},
            owner: { runId: "run_0" },
          },
          scope: { runId: "run_0", turnId: "turn_0" },
          type: "call.requested",
        },
        {
          data: {
            kind: "tool",
            name: "old_daemon",
            startedBy: { callId: "c_old_bg" },
            taskId: "task_old_bg",
          },
          scope: { turnId: "turn_0" },
          type: "task.started",
        },
        {
          data: { callId: "c_old_bg", taskId: "task_old_bg" },
          scope: { runId: "run_0", turnId: "turn_0" },
          type: "call.started",
        },
        { data: { outcome: "completed", runId: "run_0" }, type: "model.settled" },
        { data: { outcome: "completed", turnId: "turn_0" }, type: "turn.settled" },
        { data: { deliveryId: "d2", principal: BOB_PRINCIPAL }, type: "delivery.admitted" },
        {
          data: { cause: { deliveryId: "d2" }, follows: "turn_0", turnId: "turn_1" },
          type: "turn.started",
        },
      ]),
    ];

    const record = recordFromLines(lines, {
      auth: { current: BOB_AUTH, initiator: BOB_AUTH },
      turnState: {
        batches: [
          {
            assistant: [],
            key: { sequence: 1, stepIndex: 0, turnId: "turn_1" },
            work: {
              c_sleep: {
                call: { input: { seconds: 5 }, toolName: "sleep" },
                phase: {
                  driver: {
                    kind: "builtin-durable",
                    onSteer: "keep",
                    state: null,
                    version: 1,
                    waiting: { wakeAt: Date.now() + 5_000 },
                  },
                  kind: "running_driver",
                },
              },
            },
          },
        ],
        detached: [
          {
            callId: "c_old_bg",
            detached: true,
            kind: "builtin-durable",
            onSteer: "keep",
            state: null,
            task: {
              holdsTurn: false,
              status: "working",
              taskId: "task_old_bg",
              taskKind: "tool",
              toolName: "old_daemon",
            },
            version: 1,
          },
        ],
        remembered: {},
      },
    });

    expect(projectActiveTurnFromRecord(record)).toEqual({
      caller: BOB_PRINCIPAL,
      status: "running",
      turnId: "turn_1",
    });
  });

  it("folds translated legacy v26 session records into an active turn snapshot", () => {
    const reader = createV26HistoryReader();
    const rawV26 = [
      {
        data: {
          runtime: { agentId: "legacy-agent", agentName: "legacy-agent", eveVersion: "0.82.0" },
        },
        meta: { at: "2026-10-22T21:36:06.909Z", deliveryIds: ["del-v26-1"] },
        type: "session.started",
      },
      {
        data: { sequence: 0, turnId: "turn_0" },
        meta: { at: "2026-10-22T21:36:06.912Z", deliveryIds: ["del-v26-1"] },
        type: "turn.started",
      },
      {
        data: { modelId: "eve-mock/model", sequence: 0, stepIndex: 0, turnId: "turn_0" },
        meta: { at: "2026-10-22T21:36:06.914Z", deliveryIds: ["del-v26-1"] },
        type: "step.started",
      },
    ];
    const translated: StoredLine[] = [];
    rawV26.forEach((entry, index) => {
      const line = reader.read(entry, index);
      if (line !== undefined) translated.push(line);
    });

    const folded = foldActiveTurnTail(translated, { startIndex: 0 }).snapshot;
    expect(folded).toMatchObject({
      status: "running",
      turnId: "turn_0",
    });
  });

  it("taints steeredBy when an admitted cross-principal response answers a question without tainting on approvals or clearing on caller question answers", () => {
    const baseLines: StoredLine[] = [
      commit([
        { data: {}, type: "session.started" },
        { data: { deliveryId: "d_alice", principal: ALICE_PRINCIPAL }, type: "delivery.admitted" },
        {
          data: { cause: { deliveryId: "d_alice" }, follows: null, turnId: "turn_0" },
          type: "turn.started",
        },
        {
          data: {
            deliveryId: "d_alice",
            parts: [{ kind: "text", text: "Run workflow" }],
            turnId: "turn_0",
          },
          type: "delivery.consumed",
        },
        {
          data: {
            interactionId: "i_approval",
            request: { kind: "approval", prompt: "Approve?" },
            subject: { turnId: "turn_0" },
          },
          scope: { turnId: "turn_0" },
          type: "interaction.opened",
        },
        {
          data: {
            interactionId: "i_q1",
            request: { kind: "question", prompt: "Which target?" },
            subject: { turnId: "turn_0" },
          },
          scope: { turnId: "turn_0" },
          type: "interaction.opened",
        },
        {
          data: {
            interactionId: "i_q2",
            request: { kind: "question", prompt: "Confirm?" },
            subject: { turnId: "turn_0" },
          },
          scope: { turnId: "turn_0" },
          type: "interaction.opened",
        },
      ]),
      commit([
        {
          data: { deliveryId: "d_carol_app", principal: CAROL_PRINCIPAL },
          type: "delivery.admitted",
        },
        {
          data: {
            deliveryId: "d_carol_app",
            interactionId: "i_approval",
            responseId: "r_app",
            value: { optionId: "approve" },
          },
          type: "response.submitted",
        },
        { data: { responseId: "r_app" }, type: "response.admitted" },
        {
          data: { interactionId: "i_approval", outcome: "accepted" },
          scope: { turnId: "turn_0" },
          type: "interaction.settled",
        },
        {
          data: { deliveryId: "d_carol_ref", principal: CAROL_PRINCIPAL },
          type: "delivery.admitted",
        },
        {
          data: {
            deliveryId: "d_carol_ref",
            interactionId: "i_q1",
            responseId: "r_refused",
            value: { text: "ignored" },
          },
          type: "response.submitted",
        },
        {
          data: { outcome: "refused", reason: "denied", responseId: "r_refused" },
          type: "response.settled",
        },
      ]),
    ];

    expect(foldActiveTurnTail(baseLines, { startIndex: 0 }).snapshot.steeredBy).toBeUndefined();

    const afterBobQuestion = [
      ...baseLines,
      commit([
        { data: { deliveryId: "d_bob_q1", principal: BOB_PRINCIPAL }, type: "delivery.admitted" },
        {
          data: {
            deliveryId: "d_bob_q1",
            interactionId: "i_q1",
            responseId: "r_bob_q1",
            value: { text: "staging" },
          },
          type: "response.submitted",
        },
        { data: { responseId: "r_bob_q1" }, type: "response.admitted" },
        {
          data: { interactionId: "i_q1", outcome: "accepted" },
          scope: { turnId: "turn_0" },
          type: "interaction.settled",
        },
        {
          data: { deliveryId: "d_bob_q1", parts: [], turnId: "turn_0" },
          type: "delivery.consumed",
        },
      ]),
    ];

    expect(foldActiveTurnTail(afterBobQuestion, { startIndex: 0 }).snapshot.steeredBy).toEqual([
      BOB_PRINCIPAL,
    ]);

    const afterAliceQuestion = [
      ...afterBobQuestion,
      commit([
        {
          data: { deliveryId: "d_alice_q2", principal: ALICE_PRINCIPAL },
          type: "delivery.admitted",
        },
        {
          data: {
            deliveryId: "d_alice_q2",
            interactionId: "i_q2",
            responseId: "r_alice_q2",
            value: { text: "yes" },
          },
          type: "response.submitted",
        },
        { data: { responseId: "r_alice_q2" }, type: "response.admitted" },
        {
          data: { interactionId: "i_q2", outcome: "accepted" },
          scope: { turnId: "turn_0" },
          type: "interaction.settled",
        },
        {
          data: { deliveryId: "d_alice_q2", parts: [], turnId: "turn_0" },
          type: "delivery.consumed",
        },
      ]),
    ];

    expect(foldActiveTurnTail(afterAliceQuestion, { startIndex: 0 }).snapshot.steeredBy).toEqual([
      BOB_PRINCIPAL,
    ]);

    const afterAliceMessage = [
      ...afterAliceQuestion,
      commit([
        {
          data: { deliveryId: "d_alice_msg", principal: ALICE_PRINCIPAL },
          type: "delivery.admitted",
        },
        {
          data: {
            deliveryId: "d_alice_msg",
            parts: [{ kind: "text", text: "Actually do prod" }],
            turnId: "turn_0",
          },
          type: "delivery.consumed",
        },
      ]),
    ];

    expect(
      foldActiveTurnTail(afterAliceMessage, { startIndex: 0 }).snapshot.steeredBy,
    ).toBeUndefined();
  });

  it("resolves workflow-tool detached continuation label and ownerTurn via view.tasks[].startedBy.callId", () => {
    const lines: StoredLine[] = [
      commit([
        { data: {}, type: "session.started" },
        { data: { deliveryId: "d1", principal: ALICE_PRINCIPAL }, type: "delivery.admitted" },
        {
          data: { cause: { deliveryId: "d1" }, follows: null, turnId: "turn_0" },
          type: "turn.started",
        },
        { data: { owner: { turnId: "turn_0" }, runId: "run_0" }, type: "model.requested" },
        {
          data: {
            callId: "c_old",
            capability: { kind: "tool", label: "Old workflow", name: "deploy" },
            input: {},
            owner: { runId: "run_0" },
          },
          scope: { runId: "run_0", turnId: "turn_0" },
          type: "call.requested",
        },
        {
          data: {
            kind: "tool",
            name: "deploy",
            startedBy: { callId: "c_old" },
            taskId: "task_old",
          },
          scope: { turnId: "turn_0" },
          type: "task.started",
        },
        { data: { outcome: "completed", runId: "run_0" }, type: "model.settled" },
        {
          data: { outcome: "completed", turnId: "turn_0" },
          type: "turn.settled",
        },
        { data: { deliveryId: "d2", principal: ALICE_PRINCIPAL }, type: "delivery.admitted" },
        {
          data: { cause: { deliveryId: "d2" }, follows: "turn_0", turnId: "turn_1" },
          type: "turn.started",
        },
        { data: { owner: { turnId: "turn_1" }, runId: "run_1" }, type: "model.requested" },
        {
          data: {
            callId: "c_cur",
            capability: { kind: "tool", label: "Run migration", name: "migrate" },
            input: {},
            owner: { runId: "run_1" },
          },
          scope: { runId: "run_1", turnId: "turn_1" },
          type: "call.requested",
        },
        {
          data: {
            kind: "tool",
            name: "migrate",
            startedBy: { callId: "c_cur" },
            taskId: "task_cur",
          },
          scope: { turnId: "turn_1" },
          type: "task.started",
        },
        { data: { outcome: "completed", runId: "run_1" }, type: "model.settled" },
      ]),
    ];

    const record = recordFromLines(lines, {
      auth: { current: ALICE_AUTH, initiator: ALICE_AUTH },
      turnState: {
        batches: [],
        detached: [
          {
            callId: "task_old",
            detached: true,
            kind: "workflow-tool",
            onSteer: "keep",
            state: null,
            task: {
              holdsTurn: true,
              status: "working",
              taskId: "task_old",
              taskKind: "tool",
              toolName: "deploy",
            },
            version: 1,
          },
          {
            callId: "task_cur",
            detached: true,
            kind: "workflow-tool",
            onSteer: "keep",
            state: null,
            task: {
              holdsTurn: true,
              status: "working",
              taskId: "task_cur",
              taskKind: "tool",
              toolName: "migrate",
            },
            version: 1,
          },
        ],
        remembered: {},
      },
    });

    const snapshot = projectActiveTurnFromRecord(record);
    expect(snapshot.workingTasks).toEqual([
      { id: "task_cur", label: "Run migration", tool: "migrate" },
    ]);
  });

  it("defers clearing steeredBy on hasParts:false and open-approval caller messages, marks missing steerer delivery truncated, and folds fallbackSteeredByFromView", () => {
    const baseLines: StoredLine[] = [
      commit([
        { data: {}, type: "session.started" },
        {
          data: { deliveryId: "d_alice_0", principal: ALICE_PRINCIPAL },
          type: "delivery.admitted",
        },
        {
          data: { cause: { deliveryId: "d_alice_0" }, follows: null, turnId: "turn_0" },
          type: "turn.started",
        },
        { data: { deliveryId: "d_bob_1", principal: BOB_PRINCIPAL }, type: "delivery.admitted" },
        {
          data: {
            deliveryId: "d_bob_1",
            parts: [{ kind: "text", text: "Bob steers" }],
            turnId: "turn_0",
          },
          type: "delivery.consumed",
        },
        {
          data: { deliveryId: "d_alice_ctx", principal: ALICE_PRINCIPAL },
          type: "delivery.admitted",
        },
        {
          data: { deliveryId: "d_alice_ctx", parts: [], turnId: "turn_0" },
          type: "delivery.consumed",
        },
      ]),
    ];

    expect(foldActiveTurnTail(baseLines, { startIndex: 0 }).snapshot.steeredBy).toEqual([
      BOB_PRINCIPAL,
    ]);

    const withOpenApproval = [
      ...baseLines,
      commit([
        {
          data: {
            interactionId: "i_app",
            request: { kind: "approval", prompt: "Approve?" },
            subject: { turnId: "turn_0" },
          },
          scope: { turnId: "turn_0" },
          type: "interaction.opened",
        },
        {
          data: { deliveryId: "d_alice_2", principal: ALICE_PRINCIPAL },
          type: "delivery.admitted",
        },
        {
          data: {
            deliveryId: "d_alice_2",
            parts: [{ kind: "text", text: "Alice talks while approval open" }],
            turnId: "turn_0",
          },
          type: "delivery.consumed",
        },
      ]),
    ];
    expect(foldActiveTurnTail(withOpenApproval, { startIndex: 0 }).snapshot.steeredBy).toEqual([
      BOB_PRINCIPAL,
    ]);

    const missingSteerer = foldActiveTurnTail(
      [
        commit([
          {
            data: { deliveryId: "d_alice_0", principal: ALICE_PRINCIPAL },
            type: "delivery.admitted",
          },
          {
            data: { cause: { deliveryId: "d_alice_0" }, follows: null, turnId: "turn_0" },
            type: "turn.started",
          },
          {
            data: {
              deliveryId: "d_bob_missing",
              parts: [{ kind: "text", text: "Steer from earlier page" }],
              turnId: "turn_0",
            },
            type: "delivery.consumed",
          },
        ]),
      ],
      { startIndex: 5 },
    );
    expect(missingSteerer.needsStepBack).toBe(true);
    expect(missingSteerer.snapshot.truncated).toBe(true);
    expect(missingSteerer.snapshot.caller).toBeUndefined();
    expect(missingSteerer.snapshot.steeredBy).toBeUndefined();

    const fallbackRecord = recordFromLines([
      commit([
        { data: {}, type: "session.started" },
        { data: { deliveryId: "d_a0", principal: ALICE_PRINCIPAL }, type: "delivery.admitted" },
        {
          data: { cause: { deliveryId: "d_a0" }, follows: null, turnId: "turn_0" },
          type: "turn.started",
        },
        { data: { deliveryId: "d_b1", principal: BOB_PRINCIPAL }, type: "delivery.admitted" },
        {
          data: { deliveryId: "d_b1", parts: [{ kind: "text", text: "Bob" }], turnId: "turn_0" },
          type: "delivery.consumed",
        },
        { data: { deliveryId: "d_a2", principal: ALICE_PRINCIPAL }, type: "delivery.admitted" },
        {
          data: { deliveryId: "d_a2", parts: [{ kind: "text", text: "Alice" }], turnId: "turn_0" },
          type: "delivery.consumed",
        },
      ]),
    ]);
    expect(projectActiveTurnFromRecord(fallbackRecord).steeredBy).toBeUndefined();
  });

  it("ignores stale cross-turn and settled-turn facts when folding the active turn tail", () => {
    const lines: StoredLine[] = [
      commit([
        { data: {}, type: "session.started" },
        { data: { deliveryId: "d0", principal: ALICE_PRINCIPAL }, type: "delivery.admitted" },
        {
          data: { cause: { deliveryId: "d0" }, follows: null, turnId: "turn_0" },
          type: "turn.started",
        },
        { data: { outcome: "completed", turnId: "turn_0" }, type: "turn.settled" },
        { data: { deliveryId: "d1", principal: ALICE_PRINCIPAL }, type: "delivery.admitted" },
        {
          data: { cause: { deliveryId: "d1" }, follows: "turn_0", turnId: "turn_1" },
          type: "turn.started",
        },
        {
          data: {
            interactionId: "i_stale",
            request: { kind: "approval", prompt: "Stale?" },
            subject: { turnId: "turn_0" },
          },
          scope: { turnId: "turn_0" },
          type: "interaction.opened",
        },
        {
          data: {
            kind: "tool",
            name: "stale_tool",
            startedBy: { callId: "c_stale" },
            taskId: "task_stale",
          },
          scope: { turnId: "turn_0" },
          type: "task.started",
        },
        {
          data: { owner: { turnId: "turn_0" }, runId: "run_stale" },
          scope: { turnId: "turn_0" },
          type: "model.requested",
        },
      ]),
    ];

    const folded = foldActiveTurnTail(lines, { startIndex: 0 }).snapshot;
    expect(folded).toEqual({
      caller: ALICE_PRINCIPAL,
      status: "running",
      turnId: "turn_1",
    });
  });
});
