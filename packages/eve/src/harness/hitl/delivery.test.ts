import { expect, it } from "vitest";

import { answerFromText } from "#channel/resolve-text.js";
import {
  deliver,
  resolveTextInput,
  typedResponseId,
  withoutSettledInput,
} from "#harness/hitl/delivery.js";
import type { SessionView } from "#harness/session-machine/view.js";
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
  const result = resolveTextInput(view, input, answerFromText);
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
  const result = resolveTextInput(
    view,
    {
      deliveries: [{ deliveryId: "incoming", history, parts: [{ kind: "text", text: "approve" }] }],
      history,
      message: "approve",
    },
    answerFromText,
  );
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
      { answerFromText, takeQueued: true, typedAnswers },
    );
    expect(
      result.input?.answers?.map(({ interactionId, optionId }) => ({ interactionId, optionId })),
    ).toEqual(answers);
  },
);

it("withoutSettledInput ignores earlier checkpointed typed responses and strips coalesced queued approvals", () => {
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
              interactionId: "ask-prior",
              subject: { turnId: "turn_0" },
              request: { kind: "approval", prompt: "Deploy?" },
            },
          },
          {
            type: "response.submitted",
            data: {
              deliveryId: "del-prior",
              interactionId: "ask-prior",
              responseId: typedResponseId("del-prior", 0),
              value: { optionId: "approve" },
            },
          },
        ],
      },
      {
        at: "2026-10-15T00:00:01Z",
        facts: [
          {
            type: "interaction.opened",
            data: {
              interactionId: "ask-now",
              subject: { turnId: "turn_0" },
              request: { kind: "approval", prompt: "Notify?" },
            },
          },
          {
            type: "response.submitted",
            data: {
              deliveryId: "del-answer",
              interactionId: "ask-now",
              responseId: typedResponseId("del-answer", 0),
              value: { optionId: "approve" },
            },
          },
        ],
      },
    ],
    0,
  );

  const coalescedMessage = {
    deliveries: [
      { deliveryId: "del-prior", parts: [] },
      { deliveryId: "del-later", parts: [] },
    ],
    message: "Please also check staging.",
  };
  expect(withoutSettledInput(tables, new Set(["ask-prior"]), coalescedMessage, { since: 1 })).toBe(
    coalescedMessage,
  );

  const queuedApproval = {
    deliveries: [{ deliveryId: "del-queued", parts: [] }],
    message: "approve",
  };
  expect(
    withoutSettledInput(tables, new Set(["ask-now"]), queuedApproval, {
      coalescedDeliveryId: "del-answer",
      since: 1,
    }),
  ).toMatchObject({
    deliveries: [{ deliveryId: "del-queued", parts: [] }],
    message: undefined,
  });
});
