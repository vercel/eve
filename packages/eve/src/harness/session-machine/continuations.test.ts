import { describe, expect, it } from "vitest";

import { saveTransition, sessionView, transition } from "#harness/session-machine/commit.js";
import type { Batch, TurnState } from "#harness/session-machine/state.js";
import {
  cancel,
  clear,
  commitBatches,
  endContinuation,
  interruptStartedCalls,
  orphanedChildBatches,
  saveContinuations,
  settle,
} from "#harness/session-machine/transitions.js";
import {
  detachedOwnerOfBatch,
  detachedOwnerOfCall,
  detachedTreeContinuations,
  hasForegroundBatches,
  isDetachedOwnedBatch,
  storedProjection,
} from "#harness/session-machine/view.js";
import type { HarnessSession } from "#harness/types.js";
import type { ToolContinuation } from "#kernel/continuation.js";
import { inWorkPhase } from "#kernel/work-phase.js";
import { withOpenTurn, withPublished } from "#testing/session-machine.js";

const BASE: HarnessSession = {
  compaction: {},
  continuationToken: "test",
  history: [],
  sessionId: "session-cont-1",
};
const turnId = "turn_0";
const runId = `test_${turnId}_0`;

function viewOf(session: HarnessSession) {
  return sessionView(storedProjection(session.state), session.state);
}

function applyAndFold(session: HarnessSession, next: ReturnType<typeof saveContinuations>) {
  const saved = saveTransition(session, next);
  return next.events.length > 0 ? withPublished(saved, next.events) : saved;
}

function makeContinuation(
  callId: string,
  options: {
    readonly detached?: true;
    readonly status?: "working" | "idle" | "cancelled";
  } = {},
): ToolContinuation {
  return {
    callId,
    ...(options.detached === true && { detached: true as const }),
    kind: "resumable",
    onSteer: "keep",
    state: { step: callId },
    ...(options.status !== undefined && {
      task: {
        holdsTurn: false,
        status: options.status,
        taskId: `task_${callId}`,
        taskKind: "tool",
        toolName: "worker",
      },
    }),
    version: 1,
  };
}

function makeBatch(
  stepIndex: number,
  callIds: readonly string[],
  options: {
    readonly owner?: string;
    readonly runningDrivers?: readonly string[];
  } = {},
): Batch {
  const drivers = new Set(options.runningDrivers ?? []);
  return {
    assistant: [
      {
        content: callIds.map((callId) => ({
          input: {},
          toolCallId: callId,
          toolName: "worker",
          type: "tool-call" as const,
        })),
        role: "assistant",
      },
    ],
    key: { sequence: 0, stepIndex, turnId },
    ...(options.owner !== undefined && { owner: options.owner }),
    work: Object.fromEntries(
      callIds.map((callId) => [
        callId,
        {
          call: { input: {}, toolName: "worker" },
          phase: drivers.has(callId)
            ? {
                driver: {
                  kind: "resumable",
                  onSteer: "keep" as const,
                  state: { step: callId },
                  version: 1,
                },
                kind: "running_driver" as const,
              }
            : { kind: "pending" as const },
        },
      ]),
    ),
  };
}

function assertDisjointContinuations(session: HarnessSession) {
  const view = viewOf(session);
  const detachedIds = new Set((view.turn.detached ?? []).map((entry) => entry.callId));
  const liveDriverIds = new Set<string>();
  for (const batch of view.turn.batches) {
    for (const [callId, work] of Object.entries(batch.work)) {
      if (inWorkPhase(work, "running_driver")) {
        expect(detachedIds.has(callId)).toBe(false);
        liveDriverIds.add(callId);
      }
    }
  }
  const seenInView = new Set<string>();
  for (const entry of view.turn.continuations ?? []) {
    expect(seenInView.has(entry.callId)).toBe(false);
    seenInView.add(entry.callId);
  }
  return { detachedIds, liveDriverIds };
}

function sessionWithBatches(
  batches: readonly Batch[],
  detached?: readonly ToolContinuation[],
): HarnessSession {
  const open = withOpenTurn(BASE, { sequence: 0, stepIndex: 0, turnId });
  const baseView = viewOf(open);
  return saveTransition(
    open,
    transition({
      events: [],
      turn: {
        ...baseView.turn,
        batches,
        ...(detached !== undefined && { detached }),
      },
    }),
  );
}

describe("detachedOwnerOfCall and detached ownership helpers", () => {
  it("resolves deep nested Batch.owner chains stored in reverse order", () => {
    const depth = 64;
    const root = makeContinuation("root-0", { detached: true, status: "working" });
    const chain: Batch[] = [];
    for (let i = 0; i < depth; i += 1) {
      const owner = i === 0 ? "root-0" : `call-${i - 1}`;
      const callId = `call-${i}`;
      chain.push(makeBatch(i + 1, [callId], { owner, runningDrivers: [callId] }));
    }
    const foregroundBatch = makeBatch(depth + 1, ["fg-1"], { runningDrivers: ["fg-1"] });
    const turn: Pick<TurnState, "batches" | "detached"> = {
      batches: [...chain.reverse(), foregroundBatch],
      detached: [root],
    };

    const owned = detachedOwnerOfCall(turn);
    expect(owned.size).toBe(depth);
    for (let i = 0; i < depth; i += 1) {
      expect(owned.get(`call-${i}`)).toBe(root);
    }
    expect(owned.has("fg-1")).toBe(false);
    expect(detachedOwnerOfBatch(turn, chain[0]!)).toBe(root);
    expect(isDetachedOwnedBatch(turn, chain[0]!)).toBe(true);
    expect(isDetachedOwnedBatch(turn, foregroundBatch)).toBe(false);
    expect(hasForegroundBatches(turn)).toBe(true);

    const tree = detachedTreeContinuations(turn);
    expect(tree[0]).toBe(root);
    expect(tree.map((entry) => entry.callId)).not.toContain("fg-1");
    expect(tree).toHaveLength(depth + 1);
  });

  it("ignores idle and cancelled detached entries and handles multiple live roots", () => {
    const liveA = makeContinuation("root-a", { detached: true, status: "working" });
    const liveB = makeContinuation("root-b", { detached: true });
    const idle = makeContinuation("root-idle", { detached: true, status: "idle" });
    const cancelled = makeContinuation("root-cancelled", { detached: true, status: "cancelled" });

    const batchA1 = makeBatch(1, ["a-1"], { owner: "root-a" });
    const batchA2 = makeBatch(2, ["a-2"], { owner: "a-1" });
    const batchB1 = makeBatch(3, ["b-1", "b-2"], { owner: "root-b" });
    const batchIdle = makeBatch(4, ["idle-child"], { owner: "root-idle" });
    const batchCancelled = makeBatch(5, ["cancelled-child"], { owner: "root-cancelled" });

    const turn: Pick<TurnState, "batches" | "detached"> = {
      batches: [batchA2, batchIdle, batchB1, batchCancelled, batchA1],
      detached: [liveA, liveB, idle, cancelled],
    };

    const owned = detachedOwnerOfCall(turn);
    expect(owned.get("a-1")).toBe(liveA);
    expect(owned.get("a-2")).toBe(liveA);
    expect(owned.get("b-1")).toBe(liveB);
    expect(owned.get("b-2")).toBe(liveB);
    expect(owned.has("idle-child")).toBe(false);
    expect(owned.has("cancelled-child")).toBe(false);
    expect(hasForegroundBatches(turn)).toBe(true);
  });

  it("terminates on cyclic Batch.owner links and preserves direct nested detached root ownership", () => {
    const outer = makeContinuation("outer", { detached: true, status: "working" });
    const inner = makeContinuation("inner", { detached: true, status: "working" });
    const cycleA = makeBatch(1, ["cyc-b"], { owner: "outer" });
    const cycleB = makeBatch(2, ["cyc-a"], { owner: "cyc-b" });
    const cycleBack = makeBatch(3, ["cyc-b"], { owner: "cyc-a" });
    const nestedParent = makeBatch(4, ["inner"], { owner: "outer" });
    const nestedChild = makeBatch(5, ["inner-child"], { owner: "inner" });

    const turn: Pick<TurnState, "batches" | "detached"> = {
      batches: [nestedChild, cycleBack, cycleB, nestedParent, cycleA],
      detached: [outer, inner],
    };

    const owned = detachedOwnerOfCall(turn);
    expect(owned.get("cyc-b")).toBe(outer);
    expect(owned.get("cyc-a")).toBe(outer);
    expect(owned.get("inner")).toBe(outer);
    expect(owned.get("inner-child")).toBe(inner);
    expect(detachedOwnerOfBatch(turn, nestedChild)).toBe(inner);
    expect(hasForegroundBatches(turn)).toBe(false);
  });
});

describe("orphanedChildBatches", () => {
  it("cascades across deep reverse-ordered chains while preserving alive detached subtrees", () => {
    const depth = 40;
    const rootBatch = makeBatch(0, [
      "fg-0",
      "detached-live",
      "detached-idle",
      "detached-cancelled",
    ]);
    const fgChain: Batch[] = [];
    for (let i = 0; i < depth; i += 1) {
      fgChain.push(makeBatch(i + 1, [`fg-${i + 1}`], { owner: `fg-${i}` }));
    }
    const liveChild = makeBatch(100, ["live-1"], { owner: "detached-live" });
    const liveGrandchild = makeBatch(101, ["live-2"], { owner: "live-1" });
    const idleChild = makeBatch(102, ["idle-1"], { owner: "detached-idle" });
    const cancelledChild = makeBatch(103, ["cancelled-1"], { owner: "detached-cancelled" });
    const unrelated = makeBatch(104, ["other-1"]);

    const detached = [
      makeContinuation("detached-live", { detached: true, status: "working" }),
      makeContinuation("detached-idle", { detached: true, status: "idle" }),
      makeContinuation("detached-cancelled", { detached: true, status: "cancelled" }),
    ];
    const batches = [
      ...fgChain.slice().reverse(),
      liveGrandchild,
      liveChild,
      idleChild,
      cancelledChild,
      unrelated,
      rootBatch,
    ];

    const orphaned = orphanedChildBatches(batches, [rootBatch], detached);
    expect(orphaned).toHaveLength(depth + 2);
    expect(orphaned).toEqual(expect.arrayContaining([...fgChain, idleChild, cancelledChild]));
    expect(orphaned).not.toContain(liveChild);
    expect(orphaned).not.toContain(liveGrandchild);
    expect(orphaned).not.toContain(unrelated);
  });

  it("handles cyclic child links without duplicating orphaned batches and integrates with commitBatches", () => {
    const rootBatch = makeBatch(0, ["p-1", "keep-detached"]);
    const childA = makeBatch(1, ["c-a"], { owner: "p-1" });
    const childB = makeBatch(2, ["c-b"], { owner: "c-a" });
    const cycleToA = makeBatch(3, ["c-a"], { owner: "c-b" });
    const detachedChild = makeBatch(4, ["d-1"], { owner: "keep-detached" });

    const detached = [makeContinuation("keep-detached", { detached: true, status: "working" })];
    const turn: TurnState = {
      batches: [cycleToA, childB, childA, detachedChild, rootBatch],
      detached,
      remembered: {},
    };

    const orphaned = orphanedChildBatches(turn.batches, [rootBatch], detached);
    expect(orphaned).toHaveLength(3);
    expect(new Set(orphaned).size).toBe(3);

    const committed = commitBatches(turn, [rootBatch]);
    expect(committed.turn.batches).toEqual([detachedChild]);
  });
});

describe("continuation disjointness invariant", () => {
  it("never leaves a callId simultaneously in turn.detached and live running_driver across detach/save/settle/end/interrupt/cancel/clear", () => {
    const parentBatch = makeBatch(0, ["call-1", "call-2"]);
    const childBatch = makeBatch(1, ["child-1"], { owner: "call-1" });
    let session = sessionWithBatches([parentBatch, childBatch]);
    session = withPublished(session, [
      {
        data: {
          callId: "call-1",
          capability: { kind: "tool", name: "worker" },
          owner: { runId },
        },
        scope: { runId, turnId },
        type: "call.requested",
      },
      { data: { callId: "call-1" }, scope: { turnId }, type: "call.started" },
      {
        data: {
          callId: "call-2",
          capability: { kind: "tool", name: "worker" },
          owner: { runId },
        },
        scope: { runId, turnId },
        type: "call.requested",
      },
      { data: { callId: "call-2" }, scope: { turnId }, type: "call.started" },
    ]);

    session = applyAndFold(
      session,
      saveContinuations(viewOf(session), [makeContinuation("call-1"), makeContinuation("call-2")]),
    );
    let state = assertDisjointContinuations(session);
    expect(state.liveDriverIds).toEqual(new Set(["call-1", "call-2"]));
    expect(state.detachedIds.size).toBe(0);

    session = applyAndFold(
      session,
      saveContinuations(viewOf(session), [
        makeContinuation("call-1", { detached: true, status: "working" }),
      ]),
    );
    state = assertDisjointContinuations(session);
    expect(state.detachedIds).toEqual(new Set(["call-1"]));
    expect(state.liveDriverIds).toEqual(new Set(["call-2"]));
    expect(viewOf(session).projection.view.tasks["task_call-1"]?.status).toBe("running");

    session = applyAndFold(
      session,
      settle(viewOf(session), {
        results: [
          {
            part: {
              output: { type: "text", value: "detached receipt" },
              toolCallId: "call-1",
              toolName: "worker",
              type: "tool-result",
            },
          },
        ],
      }),
    );
    state = assertDisjointContinuations(session);
    expect(state.detachedIds).toEqual(new Set(["call-1"]));
    expect(state.liveDriverIds).toEqual(new Set(["call-2"]));
    expect(viewOf(session).turn.batches.some((batch) => batch.owner === "call-1")).toBe(true);

    const interrupted = interruptStartedCalls(viewOf(session));
    if (interrupted !== undefined) {
      session = applyAndFold(session, interrupted);
    }
    assertDisjointContinuations(session);

    const reattachedTransition = saveContinuations(viewOf(session), [makeContinuation("call-1")]);
    expect(reattachedTransition.events).toEqual([]);
    const reattached = applyAndFold(session, reattachedTransition);
    state = assertDisjointContinuations(reattached);
    expect(state.detachedIds).toEqual(new Set(["call-1"]));
    expect(state.liveDriverIds).toEqual(new Set(["call-2"]));
    expect(viewOf(reattached).projection.view.tasks["task_call-1"]?.status).toBe("running");

    const switchedTransition = saveContinuations(viewOf(session), [
      makeContinuation("call-2", { detached: true, status: "working" }),
      makeContinuation("call-2"),
    ]);
    expect(switchedTransition.events).toEqual([]);
    const switchedToForeground = applyAndFold(session, switchedTransition);
    state = assertDisjointContinuations(switchedToForeground);
    expect(state.detachedIds).toEqual(new Set(["call-1"]));
    expect(state.liveDriverIds).toEqual(new Set(["call-2"]));
    expect(viewOf(switchedToForeground).projection.view.tasks["task_call-2"]).toBeUndefined();

    const ended = applyAndFold(session, endContinuation(viewOf(session), "call-1", "completed"));
    state = assertDisjointContinuations(ended);
    expect(state.detachedIds.size).toBe(0);
    expect(state.liveDriverIds).toEqual(new Set(["call-2"]));
    expect(viewOf(ended).projection.view.tasks["task_call-1"]?.status).toBe("ended");

    const cancelled = applyAndFold(session, cancel(viewOf(session), {}));
    assertDisjointContinuations(cancelled);

    const cleared = applyAndFold(
      session,
      clear(viewOf(session), {
        preservedDetached: [makeContinuation("call-1", { detached: true, status: "working" })],
      }),
    );
    state = assertDisjointContinuations(cleared);
    expect(state.detachedIds).toEqual(new Set(["call-1"]));
    expect(state.liveDriverIds.size).toBe(0);
  });

  it("keeps already-detached continuations detached on foreground save so running calls settle with their real output", () => {
    const batch = makeBatch(0, ["call-1", "call-2"]);
    let session = sessionWithBatches([batch]);
    session = withPublished(session, [
      {
        data: {
          callId: "call-1",
          capability: { kind: "tool", name: "worker" },
          owner: { runId },
        },
        scope: { runId, turnId },
        type: "call.requested",
      },
      { data: { callId: "call-1" }, scope: { turnId }, type: "call.started" },
      {
        data: {
          callId: "call-2",
          capability: { kind: "tool", name: "worker" },
          owner: { runId },
        },
        scope: { runId, turnId },
        type: "call.requested",
      },
    ]);

    session = applyAndFold(
      session,
      saveContinuations(viewOf(session), [
        makeContinuation("call-1", { detached: true, status: "working" }),
        makeContinuation("call-2", { detached: true, status: "working" }),
      ]),
    );
    session = withPublished(session, [
      { data: { callId: "call-2" }, scope: { turnId }, type: "call.started" },
    ]);
    expect(viewOf(session).projection.view.tasks["task_call-1"]?.status).toBe("running");
    expect(viewOf(session).projection.view.tasks["task_call-2"]?.status).toBe("running");
    expect(viewOf(session).projection.view.calls["call-1"]?.taskId).toBe("task_call-1");
    expect(viewOf(session).projection.view.calls["call-2"]?.taskId).toBeUndefined();

    const reattachBound = saveContinuations(viewOf(session), [makeContinuation("call-1")]);
    expect(reattachBound.events).toEqual([]);
    session = applyAndFold(session, reattachBound);
    let state = assertDisjointContinuations(session);
    expect(state.detachedIds).toEqual(new Set(["call-1", "call-2"]));
    expect(state.liveDriverIds.size).toBe(0);
    expect(viewOf(session).projection.view.tasks["task_call-1"]?.status).toBe("running");
    expect(viewOf(session).projection.view.calls["call-1"]?.status).toBe("running");

    const reattachUnbound = saveContinuations(viewOf(session), [makeContinuation("call-2")]);
    expect(reattachUnbound.events).toEqual([]);
    session = applyAndFold(session, reattachUnbound);
    state = assertDisjointContinuations(session);
    expect(state.detachedIds).toEqual(new Set(["call-1", "call-2"]));
    expect(state.liveDriverIds.size).toBe(0);
    expect(viewOf(session).projection.view.tasks["task_call-2"]?.status).toBe("running");
    expect(viewOf(session).projection.view.calls["call-2"]?.status).toBe("running");

    const mixedExistingDetached = saveContinuations(viewOf(session), [
      makeContinuation("call-1", { detached: true, status: "working" }),
      makeContinuation("call-1"),
    ]);
    expect(mixedExistingDetached.events).toEqual([]);
    session = applyAndFold(session, mixedExistingDetached);
    state = assertDisjointContinuations(session);
    expect(state.detachedIds).toEqual(new Set(["call-1", "call-2"]));
    expect(state.liveDriverIds.size).toBe(0);

    session = applyAndFold(
      session,
      settle(viewOf(session), {
        results: [
          {
            part: {
              output: { type: "text", value: "detached-1" },
              toolCallId: "call-1",
              toolName: "worker",
              type: "tool-result",
            },
          },
          {
            part: {
              output: { type: "text", value: "done-2" },
              toolCallId: "call-2",
              toolName: "worker",
              type: "tool-result",
            },
          },
        ],
      }),
    );
    expect(viewOf(session).projection.view.calls["call-1"]?.status).toBe("running");
    expect(viewOf(session).projection.view.calls["call-2"]).toMatchObject({
      outcome: "completed",
      output: "done-2",
      status: "settled",
    });

    session = applyAndFold(
      session,
      endContinuation(viewOf(session), "call-1", "completed", { output: "done-1" }),
    );
    session = applyAndFold(session, endContinuation(viewOf(session), "call-2", "completed"));
    state = assertDisjointContinuations(session);
    expect(state.detachedIds.size).toBe(0);
    expect(state.liveDriverIds.size).toBe(0);
    expect(viewOf(session).projection.view.tasks["task_call-1"]).toMatchObject({
      outcome: "completed",
      status: "ended",
    });
    expect(viewOf(session).projection.view.tasks["task_call-2"]).toMatchObject({
      outcome: "completed",
      status: "ended",
    });
    expect(viewOf(session).projection.view.calls["call-1"]).toMatchObject({
      outcome: "completed",
      output: "done-1",
      status: "settled",
    });
    expect(viewOf(session).projection.view.calls["call-2"]).toMatchObject({
      outcome: "completed",
      output: "done-2",
      status: "settled",
    });
  });
});
