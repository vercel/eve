import { expect, it } from "vitest";

import { deliver, resolveTextInput } from "#harness/hitl/delivery.js";
import type { SessionView } from "#harness/session-machine/view.js";
import { tablesOf } from "#internal/testing/session-machine.js";
import type { SessionEvent } from "#protocol/session-event.js";
import { initialSessionProjection } from "#protocol/session-projection.js";
import { emptySessionView, foldLines } from "#protocol/session-projection/fold.js";

it.each([
  {
    name: "only the oldest matching prompt",
    firstOption: "approve",
    budget: false,
    expected: "first",
  },
  {
    name: "no later prompt when the shown prompt does not match",
    firstOption: "blue",
    budget: false,
    expected: undefined,
  },
  {
    name: "the budget prompt before older approvals",
    firstOption: "approve",
    budget: true,
    expected: "budget",
  },
])("typed replies answer $name", ({ firstOption, budget, expected }) => {
  const view = emptySessionView();
  const opened = (interactionId: string, kind: "approval" | "budget", optionId: string) => ({
    type: "interaction.opened",
    data: {
      interactionId,
      subject: { turnId: "turn_0" },
      request: { kind, prompt: "Choose an option", options: [{ id: optionId, label: optionId }] },
    },
  });
  foldLines(
    view,
    [
      {
        at: "2026-10-15T00:00:00Z",
        facts: [
          opened("first", "approval", firstOption),
          opened("second", "approval", "approve"),
          ...(budget ? [opened("budget", "budget", "approve")] : []),
        ],
      },
    ],
    0,
  );
  const input = { message: "approve", deliveries: [{ deliveryId: "incoming", parts: [] }] };
  const result = resolveTextInput(view, input);
  if (expected === undefined) {
    expect(result).toBe(input);
  } else {
    expect(result?.answers).toEqual([
      {
        interactionId: expected,
        optionId: "approve",
        deliveryId: "incoming",
        responseId: "response_incoming_typed_0",
      },
    ]);
    expect(result?.message).toBeUndefined();
  }
});

it("drops the history a typed answer brought, from its input and its deliveries", () => {
  const view = emptySessionView();
  foldLines(
    view,
    [
      {
        at: "2026-10-15T00:00:00Z",
        facts: [
          {
            type: "interaction.opened",
            data: {
              interactionId: "budget",
              subject: { turnId: "turn_0" },
              request: {
                kind: "budget",
                prompt: "Keep going?",
                options: [{ id: "approve", label: "approve" }],
              },
            },
          },
        ],
      },
    ],
    0,
  );
  const history = [{ role: "user" as const, text: "Alice asked for the weekly report." }];
  const result = resolveTextInput(view, {
    deliveries: [{ deliveryId: "incoming", history, parts: [{ kind: "text", text: "approve" }] }],
    history,
    message: "approve",
  });
  expect(result?.messageConsumed).toBe(true);
  expect(result?.history).toBeUndefined();
  expect(result?.deliveries).toEqual([
    { deliveryId: "incoming", parts: [{ kind: "text", text: "approve" }] },
  ]);
});

it.each([
  { typedAnswers: undefined, answers: [{ interactionId: "budget", optionId: "approve" }] },
  { typedAnswers: false, answers: undefined },
])(
  "a message behind a queued one answers the budget prompt only with typed answers $typedAnswers",
  ({ typedAnswers, answers }) => {
    const tables = emptySessionView();
    foldLines(
      tables,
      [
        {
          at: "2026-10-15T00:00:00Z",
          facts: [
            {
              type: "interaction.opened",
              data: {
                interactionId: "budget",
                subject: { turnId: "turn_0" },
                request: {
                  kind: "budget",
                  prompt: "Keep going?",
                  options: [{ id: "approve", label: "approve" }],
                },
              },
            },
          ],
        },
      ],
      0,
    );
    const view: SessionView = {
      projection: { ...initialSessionProjection(), view: tables },
      relayedRequestIds: new Set<string>(),
      responders: {},
      signIns: [],
      turn: {
        queued: { message: "Bob asked for the summary too.", deliveries: [] },
        suspended: [],
        remembered: {},
      },
    };
    const result = deliver(
      view,
      { message: "approve", deliveries: [{ deliveryId: "incoming", parts: [] }] },
      { takeQueued: true, typedAnswers },
    );
    expect(
      result.input?.answers?.map(({ interactionId, optionId }) => ({ interactionId, optionId })),
    ).toEqual(answers);
  },
);

const approvalCall = {
  data: {
    callId: "call-1",
    capability: { kind: "tool", name: "bash" },
    input: { command: "deploy --force" },
    owner: { runId: "run_0" },
  },
  scope: { turnId: "turn_0" },
  type: "call.requested",
} as const;
const approvalOpened = {
  data: {
    interactionId: "approval-1",
    request: {
      kind: "approval",
      options: [
        { id: "approve", label: "Approve" },
        { id: "cancel", label: "Cancel" },
      ],
      prompt: "Approve tool call: bash",
    },
    subject: { callId: "call-1" },
  },
  scope: { turnId: "turn_0" },
  type: "interaction.opened",
} as const;
const approvalSettled = {
  data: { interactionId: "approval-1", outcome: "withdrawn" },
  scope: { turnId: "turn_0" },
  type: "interaction.settled",
} as const;

function viewWith(facts: readonly unknown[]): SessionView {
  return {
    projection: { ...initialSessionProjection(), view: tablesOf(facts as SessionEvent[]) },
    relayedRequestIds: new Set<string>(),
    responders: {},
    signIns: [],
    turn: { remembered: {}, suspended: [] },
  };
}

function submitted(interactionId: string, optionId: string) {
  return {
    deliveryId: "delivery-1",
    interactionId,
    optionId,
    responseId: `response-${interactionId}`,
  };
}

it("converts a stale approval into a non-authorizing user message", () => {
  const { displayMessage, input } = deliver(
    viewWith([approvalCall, approvalOpened, approvalSettled]),
    { answers: [submitted("approval-1", "approve")] },
    { takeQueued: false },
  );

  expect(displayMessage).toBe("Approve");
  expect(input?.answers).toBeUndefined();
  expect(input?.message).toEqual(expect.stringContaining('"prompt": "Approve tool call: bash"'));
  expect(input?.message).toEqual(expect.stringContaining('"toolName": "bash"'));
  expect(input?.message).toEqual(expect.stringContaining('"label": "Approve"'));
  expect(input?.message).toEqual(
    expect.stringContaining("This does not authorize an earlier action"),
  );
});

it("keeps the typed message alongside a stale answer in the display message", () => {
  const { displayMessage, input } = deliver(
    viewWith([approvalCall, approvalOpened, approvalSettled]),
    { message: "Weather in Oslo?", answers: [submitted("approval-1", "approve")] },
    { takeQueued: false },
  );

  expect(displayMessage).toBe("Weather in Oslo?\n\nApprove");
  expect(input?.message).toEqual(expect.stringContaining("Weather in Oslo?"));
  expect(input?.message).toEqual(expect.stringContaining('"label": "Approve"'));
});

it("converts an attributed stale approval using its option label", () => {
  const { displayMessage, input } = deliver(
    viewWith([approvalCall, approvalOpened, approvalSettled]),
    {
      answers: [
        {
          ...submitted("approval-1", "approve"),
          responder: {
            attributes: {},
            authenticator: "test",
            principalId: "user-1",
            principalType: "user" as const,
          },
        },
      ],
    },
    { takeQueued: false },
  );

  expect(displayMessage).toBe("Approve");
  expect(input?.answers).toBeUndefined();
  expect(input?.message).toEqual(expect.stringContaining('"requestType": "approval"'));
});

it("keeps responses for pending requests structured while converting stale ones", () => {
  const { input } = deliver(
    viewWith([approvalCall, approvalOpened]),
    {
      answers: [submitted("approval-1", "approve"), submitted("question-1", "candidate")],
    },
    { takeQueued: false },
  );

  expect(input?.answers).toEqual([submitted("approval-1", "approve")]);
  expect(input?.message).toEqual(expect.stringContaining("question-1"));
  expect(input?.message).not.toEqual(expect.stringContaining("approval-1"));
});

it("keeps the non-authorization notice when request metadata is missing", () => {
  const { displayMessage, input } = deliver(
    viewWith([]),
    { answers: [submitted("approval-gone", "approve")] },
    { takeQueued: false },
  );

  expect(displayMessage).toBe("approve");
  expect(input?.message).toEqual(expect.stringContaining("approval-gone"));
  expect(input?.message).toEqual(
    expect.stringContaining("This does not authorize an earlier action"),
  );
});

it("returns the input unchanged when every response belongs to a pending request", () => {
  const stepInput = { answers: [submitted("approval-1", "approve")] };
  const { displayMessage, input } = deliver(viewWith([approvalCall, approvalOpened]), stepInput, {
    takeQueued: false,
  });

  expect(input).toBe(stepInput);
  expect(displayMessage).toBeUndefined();
});

it("drops a stale session-limit continuation answer and keeps the rest of the input", () => {
  const { displayMessage, input } = deliver(
    viewWith([]),
    { answers: [submitted("sess-1:0:limit:input:12", "deny")], message: "also do this" },
    { takeQueued: false },
  );

  expect(input?.answers).toBeUndefined();
  expect(input?.message).toBe("also do this");
  expect(displayMessage).toBeUndefined();
});

it("keeps pending and non-continuation responses while dropping stale continuation answers", () => {
  const { input } = deliver(
    viewWith([approvalCall, approvalOpened]),
    {
      answers: [
        submitted("approval-1", "approve"),
        submitted("sess-1:0:limit:input:12", "approve"),
      ],
    },
    { takeQueued: false },
  );

  expect(input?.answers).toEqual([submitted("approval-1", "approve")]);
});

it("never turns a session-limit continuation answer into a user message", () => {
  const { input } = deliver(
    viewWith([]),
    {
      answers: [submitted("question-1", "candidate"), submitted("sess-1:0:limit:input:12", "deny")],
    },
    { takeQueued: false },
  );

  expect(input?.answers).toBeUndefined();
  expect(input?.message).toEqual(expect.stringContaining("question-1"));
  expect(input?.message).not.toEqual(expect.stringContaining("limit:input"));
});
