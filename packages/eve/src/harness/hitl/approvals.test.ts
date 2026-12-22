import { expect, it } from "vitest";

import type { ModelMessage, ToolCallPart } from "ai";

import { approvalOpened } from "#harness/interaction-facts.js";
import { saveTransition, sessionView, type Transition } from "#harness/session-machine/commit.js";
import type { ApprovalAsk } from "#harness/session-machine/state.js";
import { matchSignIns } from "#harness/session-machine/host-transitions.js";
import { settle } from "#harness/session-machine/transitions.js";
import { storedProjection } from "#harness/session-machine/view.js";
import type { HarnessSession } from "#harness/types.js";
import { withParkedStep, withPublished } from "#testing/session-machine.js";
import { askRecheckedApprovals, openDeferredApprovals, requireSignIn } from "./approvals.js";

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
