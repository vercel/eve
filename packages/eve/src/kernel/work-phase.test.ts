import { describe, expect, it } from "vitest";

import {
  inWorkPhase,
  isLiveWorkPhaseKind,
  isWorkApproved,
  isWorkBatchComplete,
  isWorkSettled,
  reduceWorkPhase,
  settledPhaseOf,
  shouldStopBatchOnCancel,
  shouldStopBatchOnFailure,
  type DriverPhasePayload,
  type GenericWorkPhase,
} from "#kernel/work-phase.js";
import { recoverInterruptedBatch, type InterruptedCallFacts } from "#kernel/interrupted-batch.js";

type TestPhase = GenericWorkPhase<
  { readonly interactionId: string },
  { readonly name: string },
  { readonly userId: string },
  { readonly taskId: string },
  string,
  { readonly skill: string }
>;

const DRIVER: DriverPhasePayload = {
  kind: "builtin-durable",
  onSteer: "keep",
  state: { step: 1 },
  version: 1,
};

function workOf(phase: TestPhase) {
  return { phase };
}

describe("work-phase predicates", () => {
  it("classifies phase membership, approval, settlement, and liveness", () => {
    const phases: readonly TestPhase[] = [
      { kind: "pending" },
      { approval: { interactionId: "i1" }, kind: "awaiting_approval" },
      { interactionId: "i1", kind: "awaiting_sign_in", signIns: [{ name: "linear" }] },
      { interactionId: "i1", kind: "ready" },
      { driver: DRIVER, kind: "running_driver" },
      { kind: "running_task", task: { taskId: "t1" } },
      { kind: "settled", result: "ok" },
    ];

    expect(inWorkPhase(undefined, "pending")).toBe(false);
    expect(isWorkApproved(undefined)).toBe(false);
    expect(isWorkSettled(undefined)).toBe(false);

    expect(phases.filter((phase) => isWorkApproved(workOf(phase))).map((p) => p.kind)).toEqual([
      "awaiting_sign_in",
      "ready",
    ]);
    expect(phases.filter((phase) => isWorkSettled(workOf(phase))).map((p) => p.kind)).toEqual([
      "settled",
    ]);
    expect(phases.filter((phase) => isLiveWorkPhaseKind(phase.kind)).map((p) => p.kind)).toEqual([
      "awaiting_approval",
      "awaiting_sign_in",
      "ready",
      "running_driver",
      "running_task",
    ]);
    expect(isLiveWorkPhaseKind("pending")).toBe(false);
    expect(isLiveWorkPhaseKind("settled")).toBe(false);
  });

  it("checks batch completion and stop predicates for failure and cancel", () => {
    expect(
      isWorkBatchComplete({
        a: workOf(settledPhaseOf("done")),
        b: workOf(settledPhaseOf("done", { skill: "deploy" })),
      }),
    ).toBe(true);
    expect(
      isWorkBatchComplete({
        a: workOf(settledPhaseOf("done")),
        b: workOf({ kind: "pending" }),
      }),
    ).toBe(false);

    expect(
      shouldStopBatchOnFailure({
        owner: "parent-call",
        work: { a: workOf({ kind: "pending" }) },
      }),
    ).toBe(true);
    expect(
      shouldStopBatchOnFailure({
        work: { a: workOf({ approval: { interactionId: "i1" }, kind: "awaiting_approval" }) },
      }),
    ).toBe(false);
    expect(
      shouldStopBatchOnFailure({
        work: { a: workOf({ driver: DRIVER, kind: "running_driver" }) },
      }),
    ).toBe(true);

    expect(
      shouldStopBatchOnCancel(
        { turnId: "turn-1", work: { a: workOf({ kind: "pending" }) } },
        "turn-1",
      ),
    ).toBe(true);
    expect(
      shouldStopBatchOnCancel(
        { turnId: "turn-0", work: { a: workOf({ kind: "running_task", task: { taskId: "t1" } }) } },
        "turn-1",
      ),
    ).toBe(true);
    expect(
      shouldStopBatchOnCancel(
        { turnId: "turn-0", work: { a: workOf({ driver: DRIVER, kind: "running_driver" }) } },
        "turn-1",
      ),
    ).toBe(true);
    expect(
      shouldStopBatchOnCancel(
        { turnId: "turn-0", work: { a: workOf({ interactionId: "i1", kind: "ready" }) } },
        "turn-1",
      ),
    ).toBe(true);
    expect(
      shouldStopBatchOnCancel(
        {
          turnId: "turn-0",
          work: { a: workOf({ approval: { interactionId: "i1" }, kind: "awaiting_approval" }) },
        },
        "turn-1",
      ),
    ).toBe(false);
  });
});

describe("reduceWorkPhase", () => {
  it("transitions across pending, approval, ready, sign-in, driver, task, and settled phases", () => {
    const start: TestPhase = { kind: "pending" };
    const awaiting = reduceWorkPhase(start, {
      approval: { interactionId: "int-1" },
      type: "request_approval",
    });
    expect(awaiting).toEqual({ approval: { interactionId: "int-1" }, kind: "awaiting_approval" });

    const ready = reduceWorkPhase(awaiting, {
      clearing: { interactionId: "int-1", responder: { userId: "alice" } },
      type: "approve",
    });
    expect(ready).toEqual({
      interactionId: "int-1",
      kind: "ready",
      responder: { userId: "alice" },
    });

    const signIn = reduceWorkPhase(ready, {
      signIns: [{ name: "github" }],
      type: "require_sign_in",
    });
    expect(signIn).toEqual({
      interactionId: "int-1",
      kind: "awaiting_sign_in",
      responder: { userId: "alice" },
      signIns: [{ name: "github" }],
    });

    const stackedSignIn = reduceWorkPhase(signIn, {
      clearing: { interactionId: "int-2" },
      signIns: [{ name: "linear" }],
      type: "require_sign_in",
    });
    expect(stackedSignIn).toEqual({
      interactionId: "int-2",
      kind: "awaiting_sign_in",
      responder: { userId: "alice" },
      signIns: [{ name: "github" }, { name: "linear" }],
    });

    const emptySignIn = reduceWorkPhase(start, {
      clearing: { responder: { userId: "bob" } },
      signIns: [],
      type: "require_sign_in",
    });
    expect(emptySignIn).toEqual({ kind: "ready", responder: { userId: "bob" } });

    const driver = reduceWorkPhase(signIn, { driver: DRIVER, type: "start_driver" });
    expect(driver).toEqual({ driver: DRIVER, kind: "running_driver" });
    expect(reduceWorkPhase(driver, { type: "end_driver" })).toEqual({ kind: "pending" });
    expect(reduceWorkPhase(ready, { type: "end_driver" })).toBe(ready);

    const task = reduceWorkPhase(start, { task: { taskId: "task-1" }, type: "start_task" });
    expect(task).toEqual({ kind: "running_task", task: { taskId: "task-1" } });

    const settled = reduceWorkPhase(task, {
      result: "complete",
      skillLoad: { skill: "ops" },
      type: "settle",
    });
    expect(settled).toEqual({
      kind: "settled",
      result: "complete",
      skillLoad: { skill: "ops" },
    });
  });

  it("keeps settled phases sticky", () => {
    const settled: TestPhase = settledPhaseOf("first");
    expect(
      reduceWorkPhase(settled, {
        approval: { interactionId: "int-1" },
        type: "request_approval",
      }),
    ).toBe(settled);
    expect(reduceWorkPhase(settled, { clearing: {}, type: "approve" })).toBe(settled);
    expect(
      reduceWorkPhase(settled, { signIns: [{ name: "linear" }], type: "require_sign_in" }),
    ).toBe(settled);
    expect(reduceWorkPhase(settled, { driver: DRIVER, type: "start_driver" })).toBe(settled);
    expect(reduceWorkPhase(settled, { task: { taskId: "t1" }, type: "start_task" })).toBe(settled);
    expect(reduceWorkPhase(settled, { result: "second", type: "settle" })).toBe(settled);
  });
});

describe("recoverInterruptedBatch", () => {
  const defaultFacts: InterruptedCallFacts = {
    hasAttemptOutcome: false,
    interactionAccepted: false,
    interactionSettled: false,
    projectionCallStatus: "requested",
    started: false,
  };

  it("stops the batch when a non-driver call already started", () => {
    const decision = recoverInterruptedBatch(
      {
        c1: workOf({ kind: "pending" }),
        c2: workOf({ approval: { interactionId: "i2" }, kind: "awaiting_approval" }),
      },
      (callId) => ({ ...defaultFacts, started: callId === "c1" }),
    );
    expect(decision).toEqual({ disposition: "stop", reason: "started_call", updates: [] });
  });

  it("does not treat a started running_driver call as an interrupted started_call", () => {
    const decision = recoverInterruptedBatch(
      { c1: workOf({ driver: DRIVER, kind: "running_driver" }) },
      () => ({ ...defaultFacts, started: true }),
    );
    expect(decision).toEqual({ disposition: "keep", reason: "unchanged", updates: [] });
  });

  it("keeps the batch unchanged when no approval or approved call settled", () => {
    const decision = recoverInterruptedBatch(
      {
        c1: workOf({ approval: { interactionId: "i1" }, kind: "awaiting_approval" }),
        c2: workOf({ kind: "ready" }),
      },
      () => defaultFacts,
    );
    expect(decision).toEqual({ disposition: "keep", reason: "unchanged", updates: [] });
  });

  it("promotes an accepted unstarted approval to ready and keeps the batch live", () => {
    const decision = recoverInterruptedBatch(
      { c1: workOf({ approval: { interactionId: "i1" }, kind: "awaiting_approval" }) },
      () => ({
        ...defaultFacts,
        interactionAccepted: true,
        interactionSettled: true,
        projectionCallStatus: "requested",
      }),
    );
    expect(decision).toEqual({
      disposition: "keep",
      reason: "still_live",
      updates: [{ action: "mark_ready", callId: "c1" }],
    });
  });

  it("settles an accepted approval when its call is no longer requested or already has an outcome", () => {
    const settledCallDecision = recoverInterruptedBatch(
      { c1: workOf({ approval: { interactionId: "i1" }, kind: "awaiting_approval" }) },
      () => ({
        ...defaultFacts,
        interactionAccepted: true,
        interactionSettled: true,
        projectionCallStatus: "settled",
      }),
    );
    expect(settledCallDecision).toEqual({
      disposition: "stop",
      reason: "no_live_work",
      updates: [{ action: "settle_approval", callId: "c1" }],
    });

    const outcomeDecision = recoverInterruptedBatch(
      { c1: workOf({ approval: { interactionId: "i1" }, kind: "awaiting_approval" }) },
      () => ({
        ...defaultFacts,
        hasAttemptOutcome: true,
        interactionAccepted: true,
        interactionSettled: true,
        projectionCallStatus: "requested",
      }),
    );
    expect(outcomeDecision).toEqual({
      disposition: "stop",
      reason: "no_live_work",
      updates: [{ action: "settle_approval", callId: "c1" }],
    });
  });

  it("stops the batch when all settled approvals leave only pending or settled work", () => {
    const decision = recoverInterruptedBatch(
      {
        c1: workOf({ approval: { interactionId: "i1" }, kind: "awaiting_approval" }),
        c2: workOf({ kind: "pending" }),
      },
      (callId) => ({
        ...defaultFacts,
        interactionAccepted: false,
        interactionSettled: callId === "c1",
      }),
    );
    expect(decision).toEqual({
      disposition: "stop",
      reason: "no_live_work",
      updates: [{ action: "settle_approval", callId: "c1" }],
    });
  });

  it("settles finished ready/sign-in calls while keeping sibling live work open", () => {
    const decision = recoverInterruptedBatch(
      {
        c1: workOf({ interactionId: "i1", kind: "ready" }),
        c2: workOf({ interactionId: "i2", kind: "awaiting_sign_in", signIns: [{ name: "slack" }] }),
        c3: workOf({ approval: { interactionId: "i3" }, kind: "awaiting_approval" }),
      },
      (callId) => ({
        ...defaultFacts,
        hasAttemptOutcome: callId === "c1",
        projectionCallStatus: callId === "c2" ? "settled" : "requested",
      }),
    );
    expect(decision).toEqual({
      disposition: "keep",
      reason: "still_live",
      updates: [
        { action: "settle_approved", callId: "c1" },
        { action: "settle_approved", callId: "c2" },
      ],
    });
  });
});
