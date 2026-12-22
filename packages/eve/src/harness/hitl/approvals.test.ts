import { expect, it } from "vitest";

import type { ModelMessage, ToolCallPart } from "ai";

import { approvalOpened, responseAdmitted, responseSubmitted } from "#harness/interaction-facts.js";
import { TASK_WAIT_TOOL_NAME } from "#protocol/task-tools.js";
import { saveTransition, sessionView, type Transition } from "#harness/session-machine/commit.js";
import type { ApprovalAsk } from "#harness/session-machine/state.js";
import { matchSignIns } from "#harness/session-machine/host-transitions.js";
import { settle } from "#harness/session-machine/transitions.js";
import { storedProjection } from "#harness/session-machine/view.js";
import type { HarnessSession } from "#harness/types.js";
import { withOpenTurn, withParkedStep, withPublished } from "#testing/session-machine.js";
import { interactionDeadline } from "./deadlines.js";
import {
  askApprovals,
  askRecheckedApprovals,
  expireApprovals,
  expireSignIns,
  openDeferredApprovals,
  requireSignIn,
  requestLimit,
  settleLimit,
} from "./approvals.js";

const batchCall = (callId: string, toolName: string, input: unknown): ToolCallPart => ({
  input,
  toolCallId: callId,
  toolName,
  type: "tool-call",
});

const batchMessages = (calls: readonly ToolCallPart[]): ModelMessage[] => [
  { content: [...calls], role: "assistant" },
];

const BASE: HarnessSession = {
  compaction: {},
  continuationToken: "test",
  history: [],
  sessionId: "session-1",
};

function ask(callId: string): ApprovalAsk {
  return {
    call: { callId, input: {}, toolName: callId },
    interactionId: `approval-${callId}`,
    request: { kind: "approval", prompt: `Approve ${callId}?` },
  };
}

function viewOf(session: HarnessSession) {
  return sessionView(storedProjection(session.state), session.state);
}

function apply(session: HarnessSession, change: Transition): HarnessSession {
  return withPublished(saveTransition(session, change), change.events);
}

it.each([false, true])(
  "opens each deferred approval once its sibling task finishes (prior request published: %s)",
  (published) => {
    const deferred = ask("lookup");
    const rechecked = ask("weather");
    let session = withParkedStep(BASE, {
      messages: batchMessages([
        batchCall("weather", "weather", {}),
        batchCall("lookup", "lookup", {}),
        batchCall("forecast", "forecast", {}),
      ]),
      requests: [deferred],
      tasks: [
        {
          callId: "forecast",
          entry: { entryPoint: "execute" },
          input: {},
          kind: "workflow-task",
          toolName: "forecast",
          workflowId: "forecast",
        },
      ],
    });
    session = withPublished(
      session,
      [rechecked.call, deferred.call].map(({ callId, toolName }) => ({
        type: "call.requested" as const,
        data: {
          callId,
          capability: { kind: "tool" as const, name: toolName },
          owner: { runId: "test_turn-1_0" },
        },
      })),
    );
    if (published) session = withPublished(session, [approvalOpened(deferred)]);
    session = apply(
      session,
      requireSignIn(viewOf(session), {
        calls: [{ call: rechecked.call, connections: ["weather"] }],
        challenges: [
          {
            attemptId: "weather-attempt",
            challenge: { url: "https://example.test/sign-in" },
            hookUrl: "https://example.test/callback",
            name: "weather",
          },
        ],
      }),
    );
    session = apply(session, matchSignIns(viewOf(session), { attemptIds: ["weather-attempt"] }));
    const reask = askRecheckedApprovals(viewOf(session), {
      requests: [rechecked],
      responseAuthRequiredRequestIds: [],
    });
    expect(reask.events).toEqual([]);
    session = apply(session, reask);
    expect(openDeferredApprovals(viewOf(session)).events).toEqual([]);

    session = apply(
      session,
      settle(viewOf(session), {
        results: [
          {
            part: {
              output: { type: "text", value: "Sunny" },
              toolCallId: "forecast",
              toolName: "forecast",
              type: "tool-result",
            },
          },
        ],
      }),
    );
    const opened = openDeferredApprovals(viewOf(session));
    expect(opened.events.map((event) => event.data)).toMatchObject([
      ...(!published ? [{ interactionId: deferred.interactionId }] : []),
      { interactionId: rechecked.interactionId },
    ]);
    session = apply(session, opened);
    expect(openDeferredApprovals(viewOf(session)).events).toEqual([]);
  },
);

it("expires only open, unanswered approvals whose expiresAt passed, as denied calls", () => {
  const openedAt = Date.parse("2026-01-01T00:00:00.000Z");
  const refund: ApprovalAsk = {
    ...ask("refund"),
    request: {
      ...ask("refund").request,
      expiresAt: new Date(openedAt + 60_000).toISOString(),
    },
  };
  const deploy: ApprovalAsk = {
    ...ask("deploy"),
    request: {
      ...ask("deploy").request,
      expiresAt: new Date(openedAt + 30_000).toISOString(),
    },
  };
  const lookup = ask("lookup");
  const asks = [refund, deploy, lookup];
  const event = { sequence: 1, stepIndex: 0, turnId: "turn-1" };
  let session = withPublished(
    withOpenTurn(BASE, event),
    asks.map(({ call }) => ({
      type: "call.requested" as const,
      data: {
        callId: call.callId,
        capability: { kind: "tool" as const, name: call.toolName },
        owner: { runId: "test_turn-1_0" },
      },
    })),
  );
  session = apply(
    session,
    askApprovals(viewOf(session), {
      event,
      messages: batchMessages(asks.map(({ call }) => batchCall(call.callId, call.toolName, {}))),
      requests: asks,
      tasks: [],
    }),
  );
  session = withPublished(session, [
    { data: { deliveryId: "delivery-1" }, type: "delivery.admitted" },
    responseSubmitted({
      deliveryId: "delivery-1",
      interactionId: deploy.interactionId,
      responseId: "response-1",
      value: { optionId: "approve" },
    }),
    responseAdmitted("response-1"),
  ]);

  expect(interactionDeadline(viewOf(session))).toBe(openedAt + 60_000);
  expect(expireApprovals(viewOf(session), openedAt + 59_999).events).toEqual([]);

  const expired = expireApprovals(viewOf(session), openedAt + 60_000);
  expect(expired.events.map(({ type, data }) => ({ type, data }))).toMatchObject([
    {
      type: "interaction.settled",
      data: { interactionId: refund.interactionId, outcome: "expired" },
    },
    {
      type: "call.settled",
      data: {
        callId: "refund",
        cause: { interactionId: refund.interactionId },
        outcome: "rejected",
      },
    },
  ]);
  session = apply(session, expired);
  expect(viewOf(session).projection.view.interactions[refund.interactionId]?.outcome).toBe(
    "expired",
  );
  expect(interactionDeadline(viewOf(session))).toBeUndefined();
});

it("defers opening an expiring approval until a sibling eve__task_wait settles", () => {
  const refund = ask("refund");
  const event = { sequence: 1, stepIndex: 0, turnId: "turn-1" };
  let session = withPublished(withOpenTurn(BASE, event), [
    {
      type: "call.requested",
      data: {
        callId: "refund",
        capability: { kind: "tool", name: "refund" },
        owner: { runId: "test_turn-1_0" },
      },
    },
    {
      type: "call.requested",
      data: {
        callId: "wait-1",
        capability: { kind: "control", name: TASK_WAIT_TOOL_NAME },
        owner: { runId: "test_turn-1_0" },
      },
    },
  ]);
  const asked = askApprovals(viewOf(session), {
    event,
    expiresAt: new Date(Date.parse("2026-01-01T00:00:00.000Z") + 60_000).toISOString(),
    messages: batchMessages([
      batchCall("refund", "refund", {}),
      batchCall("wait-1", TASK_WAIT_TOOL_NAME, {}),
    ]),
    requests: [refund],
    tasks: [],
  });
  expect(asked.events).toEqual([]);
  session = apply(session, asked);
  expect(interactionDeadline(viewOf(session))).toBeUndefined();
  expect(openDeferredApprovals(viewOf(session)).events).toEqual([]);

  session = apply(
    session,
    settle(viewOf(session), {
      results: [
        {
          part: {
            output: { type: "text", value: "Task completed." },
            toolCallId: "wait-1",
            toolName: TASK_WAIT_TOOL_NAME,
            type: "tool-result",
          },
        },
      ],
    }),
  );
  const laterDeadline = Date.parse("2026-01-01T00:02:00.000Z");
  const opened = openDeferredApprovals(viewOf(session), new Date(laterDeadline).toISOString());
  expect(opened.events.map((entry) => entry.data)).toMatchObject([
    {
      interactionId: refund.interactionId,
      request: { expiresAt: new Date(laterDeadline).toISOString() },
    },
  ]);
  session = apply(session, opened);
  expect(interactionDeadline(viewOf(session))).toBe(laterDeadline);
});

it("expires unanswered budget and sign-in interactions using request.expiresAt", () => {
  const openedAt = Date.parse("2026-01-01T00:00:00.000Z");
  const event = { sequence: 1, stepIndex: 0, turnId: "turn-1" };
  let session = withOpenTurn(BASE, event);

  const budgetExpiresAt = new Date(openedAt + 15_000).toISOString();
  session = apply(
    session,
    requestLimit(
      viewOf(session),
      {
        interactionId: "budget-1",
        request: { kind: "budget", prompt: "Continue?" },
      },
      budgetExpiresAt,
    ),
  );
  expect(interactionDeadline(viewOf(session))).toBe(openedAt + 15_000);
  expect(settleLimit(viewOf(session), openedAt + 14_999).events).toEqual([]);
  const budgetExpired = settleLimit(viewOf(session), openedAt + 15_000);
  expect(budgetExpired.limit).toEqual({ granted: false });
  expect(budgetExpired.events).toMatchObject([
    { data: { interactionId: "budget-1", outcome: "expired" }, type: "interaction.settled" },
  ]);
  session = apply(session, budgetExpired);
  expect(interactionDeadline(viewOf(session))).toBeUndefined();

  const signInExpiresAt = new Date(openedAt + 20_000).toISOString();
  session = apply(
    session,
    requireSignIn(viewOf(session), {
      challenges: [
        {
          attemptId: "sign-in-1",
          challenge: { url: "https://example.test/auth" },
          hookUrl: "https://example.test/cb",
          name: "github",
        },
      ],
      expiresAt: () => signInExpiresAt,
    }),
  );
  expect(interactionDeadline(viewOf(session))).toBe(openedAt + 20_000);
  expect(expireSignIns(viewOf(session), openedAt + 19_999).events).toEqual([]);
  const signInExpired = expireSignIns(viewOf(session), openedAt + 20_000);
  expect(signInExpired.events).toMatchObject([
    { data: { interactionId: "sign-in-1", outcome: "expired" }, type: "interaction.settled" },
  ]);
  session = apply(session, signInExpired);
  expect(viewOf(session).signIns).toEqual([]);
  expect(interactionDeadline(viewOf(session))).toBeUndefined();
});
