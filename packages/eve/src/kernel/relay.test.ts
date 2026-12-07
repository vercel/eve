import { describe, expect, it } from "vitest";

import {
  hasDeliverableParentContent,
  isStaleRelayedOrBudgetAnswer,
  matchesRelayedMirror,
  resolveRelaySubjectCallId,
  staleRelayedAnswerReason,
} from "#kernel/relay.js";
import { createStreamChecker } from "#protocol/session-events/checker.js";
import type { StoredLine } from "#protocol/session-events/envelope.js";
import { emptySessionView, foldLines } from "#protocol/session-projection/fold.js";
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

  it("satisfies createStreamChecker introduce-before-reference across a resumed multi-turn task", () => {
    const history: StoredLine[] = [
      {
        at: AT,
        facts: [
          { data: {}, type: "session.started" },
          { data: { deliveryId: "d_0" }, type: "delivery.admitted" },
        ],
      },
      {
        at: AT,
        facts: [
          {
            data: { cause: { deliveryId: "d_0" }, follows: null, turnId: "turn_0" },
            scope: { turnId: "turn_0" },
            type: "turn.started",
          },
          {
            data: { owner: { turnId: "turn_0" }, runId: "run_0" },
            scope: { runId: "run_0", turnId: "turn_0" },
            type: "model.requested",
          },
          {
            data: { attempt: 1, modelId: "test", runId: "run_0" },
            scope: { runId: "run_0", turnId: "turn_0" },
            type: "model.started",
          },
          {
            data: {
              callId: "call_one",
              capability: { kind: "agent", name: "helper" },
              owner: { runId: "run_0" },
            },
            scope: { runId: "run_0", turnId: "turn_0" },
            type: "call.requested",
          },
          {
            data: {
              kind: "agent",
              name: "helper",
              startedBy: { callId: "call_one" },
              taskId: "task_1",
            },
            scope: { turnId: "turn_0" },
            type: "task.started",
          },
          {
            data: { callId: "call_one", taskId: "task_1" },
            scope: { turnId: "turn_0" },
            type: "call.started",
          },
          {
            data: {
              name: "helper",
              owner: { taskId: "task_1" },
              sessionId: "child-1",
              stream: "/s/child-1",
            },
            scope: { turnId: "turn_0" },
            type: "child.opened",
          },
          {
            data: { callId: "call_one", outcome: "completed", output: {} },
            scope: { turnId: "turn_0" },
            type: "call.settled",
          },
          {
            data: { outcome: "completed", runId: "run_0" },
            scope: { runId: "run_0", turnId: "turn_0" },
            type: "model.settled",
          },
          {
            data: { outcome: "completed", turnId: "turn_0" },
            scope: { turnId: "turn_0" },
            type: "turn.settled",
          },
        ],
      },
      {
        at: AT,
        facts: [
          { data: { deliveryId: "d_1" }, type: "delivery.admitted" },
          {
            data: { cause: { deliveryId: "d_1" }, follows: "turn_0", turnId: "turn_1" },
            scope: { turnId: "turn_1" },
            type: "turn.started",
          },
          {
            data: { owner: { turnId: "turn_1" }, runId: "run_1" },
            scope: { runId: "run_1", turnId: "turn_1" },
            type: "model.requested",
          },
          {
            data: { attempt: 1, modelId: "test", runId: "run_1" },
            scope: { runId: "run_1", turnId: "turn_1" },
            type: "model.started",
          },
          {
            data: {
              callId: "call_two",
              capability: { kind: "agent", name: "helper" },
              owner: { runId: "run_1" },
            },
            scope: { runId: "run_1", turnId: "turn_1" },
            type: "call.requested",
          },
          {
            data: { callId: "call_two", taskId: "task_1" },
            scope: { turnId: "turn_1" },
            type: "call.started",
          },
          {
            data: { callId: "call_two", childDeliveryId: "cd_2", sessionId: "child-1" },
            scope: { turnId: "turn_1" },
            type: "child.sent",
          },
        ],
      },
    ];

    const folded = emptySessionView();
    foldLines(folded, history, 0, { retention: "operational" });
    const subjectCallId = resolveRelaySubjectCallId(folded, {
      callId: "call_one",
      childSessionId: "child-1",
    });
    expect(subjectCallId).toBe("call_two");

    expect(
      resolveRelaySubjectCallId(folded, {
        callId: "call_unrelated",
        childSessionId: "child-1",
      }),
    ).toBeUndefined();

    const relayedLine: StoredLine = {
      at: AT,
      facts: [
        {
          data: {
            interactionId: "budget_1",
            origin: { interactionId: "budget_1", sessionId: "child-1" },
            request: { kind: "budget", prompt: "Continue?" },
            subject: { callId: subjectCallId! },
          },
          scope: { turnId: "turn_1" },
          type: "interaction.opened",
        },
      ],
    };

    const checker = createStreamChecker();
    const violations = [...history, relayedLine].flatMap((line, i) => checker.check(line, i));
    expect(violations).toEqual([]);

    foldLines(folded, [relayedLine], history.length, { retention: "operational" });
    const mirror = folded.interactions.budget_1!;
    expect(
      matchesRelayedMirror(folded, mirror, { callId: "call_one", childSessionId: "child-1" }),
    ).toBe(true);

    foldLines(
      folded,
      [
        {
          at: AT,
          facts: [
            {
              data: {
                callId: "call_three",
                capability: { kind: "agent", name: "helper" },
                owner: { runId: "run_1" },
              },
              scope: { runId: "run_1", turnId: "turn_1" },
              type: "call.requested",
            },
            {
              data: { callId: "call_three", taskId: "task_1" },
              scope: { turnId: "turn_1" },
              type: "call.started",
            },
            {
              data: { callId: "call_three", childDeliveryId: "cd_3", sessionId: "child-1" },
              scope: { turnId: "turn_1" },
              type: "child.sent",
            },
            {
              data: { callId: "call_two", outcome: "completed" },
              scope: { turnId: "turn_1" },
              type: "call.settled",
            },
            {
              data: { outcome: "completed", taskId: "task_1" },
              scope: { turnId: "turn_1" },
              type: "task.ended",
            },
          ],
        },
      ],
      history.length + 1,
      { retention: "operational" },
    );
    expect(
      matchesRelayedMirror(folded, mirror, { callId: "call_one", childSessionId: "child-1" }),
    ).toBe(true);
    expect(
      matchesRelayedMirror(folded, mirror, { callId: "call_unrelated", childSessionId: "child-1" }),
    ).toBe(false);
  });

  it("keeps mirroring on task.startedBy.callId when a running task's starting call was pruned under operational retention", () => {
    const tables = {
      ...emptySessionView(),
      tasks: {
        task_1: {
          introducedAt: 1,
          kind: "agent" as const,
          name: "helper",
          startedAt: AT,
          startedBy: { callId: "call_pruned" },
          status: "running" as const,
          taskId: "task_1",
        },
      },
    };
    expect(
      resolveRelaySubjectCallId(tables, { callId: "call_pruned", childSessionId: "child-1" }),
    ).toBe("call_pruned");
  });

  it("identifies stale relayed/budget answers and refuses metadata-only channel payloads like Slack state", () => {
    const openSession = tables({
      interactions: {
        budget_settled: {
          interactionId: "budget_settled",
          introducedAt: 1,
          request: { kind: "budget", prompt: "Continue?" },
          startedAt: AT,
          status: "settled",
          subject: { turnId: "turn_0" },
        },
        relayed_open: {
          interactionId: "relayed_open",
          introducedAt: 2,
          origin: { interactionId: "child_1", sessionId: "child" },
          request: { kind: "approval", prompt: "Approve?" },
          startedAt: AT,
          status: "open",
          subject: { callId: "call_1" },
        },
        relayed_settled: {
          interactionId: "relayed_settled",
          introducedAt: 3,
          origin: { interactionId: "child_2", sessionId: "child" },
          request: { kind: "budget", prompt: "Continue child?" },
          startedAt: AT,
          status: "settled",
          subject: { callId: "call_1" },
        },
        workflow_question_settled: {
          interactionId: "workflow_question_settled",
          introducedAt: 4,
          origin: { interactionId: "ask_1", sessionId: "wrun_1" },
          request: { kind: "question", prompt: "Which day?" },
          startedAt: AT,
          status: "settled",
          subject: { callId: "call_2" },
        },
      },
      session: { status: "open", turnCount: 1 },
    });

    expect(isStaleRelayedOrBudgetAnswer(openSession, "budget_settled")).toBe(true);
    expect(isStaleRelayedOrBudgetAnswer(openSession, "relayed_settled")).toBe(true);
    expect(isStaleRelayedOrBudgetAnswer(openSession, "workflow_question_settled")).toBe(false);
    expect(isStaleRelayedOrBudgetAnswer(openSession, "s1:limit:usage:1000")).toBe(true);
    expect(isStaleRelayedOrBudgetAnswer(openSession, "relayed_open")).toBe(false);
    expect(isStaleRelayedOrBudgetAnswer(tables({}), "s1:limit:usage:1000")).toBe(false);

    expect(staleRelayedAnswerReason(["budget_settled"], openSession)).toBe(
      'Interaction "budget_settled" is already settled.',
    );
    expect(staleRelayedAnswerReason(["s1:limit:usage:1000"], openSession)).toBe(
      'Interaction "s1:limit:usage:1000" is no longer open.',
    );

    expect(hasDeliverableParentContent(undefined)).toBe(false);
    expect(hasDeliverableParentContent({ state: { slackUser: "U1" } } as never)).toBe(false);
    expect(hasDeliverableParentContent({ message: "hello" })).toBe(true);
    expect(hasDeliverableParentContent({ answers: [{}] })).toBe(true);
  });
});
