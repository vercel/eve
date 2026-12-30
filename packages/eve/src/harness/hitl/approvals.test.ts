import { expect, it } from "vitest";

import type { ModelMessage, ToolCallPart } from "ai";

import { approvalOpened } from "#harness/interaction-facts.js";
import { saveTransition, sessionView, type Transition } from "#harness/session-machine/commit.js";
import { writeTurnState, type ApprovalAsk } from "#harness/session-machine/state.js";
import { matchSignIns } from "#harness/session-machine/host-transitions.js";
import { settle } from "#harness/session-machine/transitions.js";
import { storedProjection } from "#harness/session-machine/view.js";
import type { HarnessSession } from "#harness/types.js";
import { withParkedStep, withPublished } from "#testing/session-machine.js";
import {
  askRecheckedApprovals,
  openDeferredApprovals,
  requireSignIn,
  settleApprovals,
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

it("expands preserveBatchOwners transitively so steering preserves descendant batch approvals under a detaching ancestor", () => {
  const leafAsk = ask("leaf-gated");
  let session = withPublished(BASE, [
    { data: {}, type: "session.started" },
    {
      data: { cause: { policy: "system" }, follows: null, turnId: "turn_0" },
      type: "turn.started",
    },
    { data: { owner: { turnId: "turn_0" }, runId: "run_0" }, type: "model.requested" },
    {
      data: {
        callId: "leaf-gated",
        capability: { kind: "tool", name: "leaf-gated" },
        input: {},
        owner: { runId: "run_0" },
      },
      scope: { runId: "run_0", turnId: "turn_0" },
      type: "call.requested",
    },
    approvalOpened(leafAsk),
  ]);
  session = writeTurnState(session, {
    batches: [
      {
        assistant: [],
        key: { sequence: 0, stepIndex: 0, turnId: "turn_0" },
        owner: "cm-root",
        work: {
          "mid-tool": {
            call: { input: {}, toolName: "mid_tool" },
            phase: {
              driver: { kind: "builtin-durable", onSteer: "cancel", state: {}, version: 1 },
              kind: "running_driver",
            },
          },
        },
      },
      {
        assistant: [],
        key: { sequence: 0, stepIndex: 1, turnId: "turn_0" },
        owner: "mid-tool",
        work: {
          "leaf-gated": {
            call: leafAsk.call,
            phase: {
              approval: { interactionId: leafAsk.interactionId, request: leafAsk.request },
              kind: "awaiting_approval",
            },
          },
        },
      },
    ],
    remembered: {},
  });

  const settled = settleApprovals(viewOf(session), {
    preserveBatchOwners: new Set(["cm-root"]),
    steer: true,
  });
  expect(settled.events).toEqual([]);
  const leafBatch = settled.turn?.batches.find((b) => b.owner === "mid-tool");
  expect(leafBatch?.work["leaf-gated"]?.phase.kind).toBe("awaiting_approval");
});
