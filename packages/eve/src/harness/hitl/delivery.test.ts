import { expect, it } from "vitest";

import { admitAnswers } from "#harness/hitl/approvals.js";
import {
  deliver,
  resolveTextInput,
  typedResponseId,
  withoutSettledInput,
} from "#harness/hitl/delivery.js";
import type { SessionView } from "#harness/session-machine/view.js";
import { attachClientContext, readClientContext } from "#internal/client-context.js";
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

it("ignores repeated answers to a settled approval while another approval or sign-in is open, settling the delivery ignored", () => {
  const settledAndOpen = emptySessionView();
  foldLines(
    settledAndOpen,
    [
      {
        at: "2026-10-22T00:00:00.000Z",
        facts: [
          { data: {}, type: "session.started" },
          { data: { deliveryId: "d-0" }, type: "delivery.admitted" },
          {
            data: { cause: { deliveryId: "d-0" }, follows: null, turnId: "t-1" },
            type: "turn.started",
          },
          {
            data: {
              interactionId: "ask-settled",
              request: { kind: "approval", prompt: "Deploy?" },
              subject: { turnId: "t-1" },
            },
            type: "interaction.opened",
          },
          {
            data: { interactionId: "ask-settled", outcome: "accepted" },
            type: "interaction.settled",
          },
          {
            data: {
              interactionId: "ask-open",
              request: { kind: "approval", prompt: "Migrate?" },
              subject: { turnId: "t-1" },
            },
            type: "interaction.opened",
          },
          { data: { deliveryId: "d-repeat" }, type: "delivery.admitted" },
        ],
      },
    ],
    0,
  );
  const viewWithOpenApproval: SessionView = {
    projection: { ...initialSessionProjection(), view: settledAndOpen },
    relayedRequestIds: new Set(),
    responders: {},
    signIns: [],
    turn: { remembered: {}, suspended: [] },
  };
  const repeat = {
    answers: [
      {
        deliveryId: "d-repeat",
        interactionId: "ask-settled",
        optionId: "approve",
        responseId: "r-repeat",
      },
    ],
    deliveries: [{ deliveryId: "d-repeat", parts: [] }],
  };

  const delivered = deliver(viewWithOpenApproval, repeat, { takeQueued: false });
  expect(delivered).toEqual({
    ignoredDeliveryIds: ["d-repeat"],
    input: undefined,
    takeQueued: false,
  });

  const settled = admitAnswers(viewWithOpenApproval, {
    check: { admit: [], refused: [], weigh: {} },
    delivery: delivered.input,
    ignoredDeliveryIds: delivered.ignoredDeliveryIds,
  });
  expect(settled.events).toContainEqual({
    data: { deliveryId: "d-repeat", outcome: "ignored" },
    type: "delivery.settled",
  });

  const onlySettled = emptySessionView();
  foldLines(
    onlySettled,
    [
      {
        at: "2026-10-22T00:00:00.000Z",
        facts: [
          { data: {}, type: "session.started" },
          {
            data: {
              interactionId: "ask-settled",
              request: { kind: "approval", prompt: "Deploy?" },
              subject: { turnId: "t-1" },
            },
            type: "interaction.opened",
          },
          {
            data: { interactionId: "ask-settled", outcome: "accepted" },
            type: "interaction.settled",
          },
        ],
      },
    ],
    0,
  );
  const viewWithSignIn: SessionView = {
    projection: { ...initialSessionProjection(), view: onlySettled },
    relayedRequestIds: new Set(),
    responders: {},
    signIns: [
      {
        attemptId: "sign-1",
        challenge: { displayName: "GitHub", url: "https://idp.example/auth" },
        hookUrl: "https://v.example/callback",
        name: "github",
        resume: {},
      },
    ],
    turn: { remembered: {}, suspended: [] },
  };
  expect(deliver(viewWithSignIn, repeat, { takeQueued: false })).toEqual({
    ignoredDeliveryIds: ["d-repeat"],
    input: undefined,
    takeQueued: false,
  });

  const withQueuedMetadata: SessionView = {
    ...viewWithOpenApproval,
    turn: {
      queued: attachClientContext(
        {
          context: ["queued ctx"],
          outputSchema: { type: "object" },
        },
        ["ctx-from-weigh"],
      ),
      remembered: {},
      suspended: [],
    },
  };
  const preserved = deliver(withQueuedMetadata, repeat, { takeQueued: true });
  expect(preserved.ignoredDeliveryIds).toEqual(["d-repeat"]);
  expect(preserved.input?.context).toEqual(["queued ctx"]);
  expect(preserved.input?.outputSchema).toEqual({ type: "object" });
  expect(readClientContext(preserved.input)).toEqual(["ctx-from-weigh"]);
});
