import { expect, it } from "vitest";

import { resolveTextInput, resolveTypedApproval, typedResponseId } from "#harness/hitl/delivery.js";
import { withoutSettledInput } from "#hosts/workflow/session/interrupted-step.js";
import { emptySessionView, foldLines } from "#protocol/session-projection/fold.js";
import { initialSessionProjection } from "#protocol/session-projection.js";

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

it("resolveTypedApproval skips older detached background approvals so a foreground approval still resolves", () => {
  const projection = initialSessionProjection();
  foldLines(
    projection.view,
    [
      {
        at: "2026-10-15T00:00:00Z",
        facts: [
          { data: {}, type: "session.started" },
          {
            data: { cause: { policy: "system" }, follows: null, turnId: "turn_0" },
            type: "turn.started",
          },
          { data: { owner: { turnId: "turn_0" }, runId: "run_0" }, type: "model.requested" },
          {
            data: {
              callId: "c-bg-root",
              capability: { kind: "tool", name: "cm_root" },
              input: {},
              owner: { runId: "run_0" },
            },
            scope: { runId: "run_0", turnId: "turn_0" },
            type: "call.requested",
          },
          {
            data: {
              kind: "tool",
              name: "cm_root",
              startedBy: { callId: "c-bg-root" },
              taskId: "task-bg-1",
            },
            scope: { turnId: "turn_0" },
            type: "task.started",
          },
          {
            data: {
              callId: "c-bg-inner",
              capability: { kind: "tool", name: "inner_op" },
              input: {},
              owner: { taskId: "task-bg-1" },
            },
            scope: { taskId: "task-bg-1", turnId: "turn_0" },
            type: "call.requested",
          },
          {
            data: {
              interactionId: "ask-bg-older",
              request: {
                kind: "approval",
                options: [{ id: "approve", label: "Approve" }],
                prompt: "Approve background op?",
              },
              subject: { callId: "c-bg-inner" },
            },
            scope: { taskId: "task-bg-1", turnId: "turn_0" },
            type: "interaction.opened",
          },
          {
            data: {
              callId: "c-fg",
              capability: { kind: "tool", name: "fg_op" },
              input: {},
              owner: { runId: "run_0" },
            },
            scope: { runId: "run_0", turnId: "turn_0" },
            type: "call.requested",
          },
          {
            data: {
              interactionId: "ask-fg-newer",
              request: {
                kind: "approval",
                options: [{ id: "approve", label: "Approve" }],
                prompt: "Approve foreground op?",
              },
              subject: { callId: "c-fg" },
            },
            scope: { turnId: "turn_0" },
            type: "interaction.opened",
          },
        ],
      },
    ],
    0,
  );

  const resolved = resolveTypedApproval(
    {
      projection,
      turn: {
        batches: [
          {
            assistant: [],
            key: { sequence: 0, stepIndex: 0, turnId: "turn_0" },
            owner: "c-bg-root",
            work: {
              "c-bg-inner": {
                call: { input: {}, toolName: "inner_op" },
                phase: {
                  approval: {
                    interactionId: "ask-bg-older",
                    request: { kind: "approval", prompt: "Approve background op?" },
                  },
                  kind: "awaiting_approval",
                },
              },
            },
          },
          {
            assistant: [],
            key: { sequence: 0, stepIndex: 1, turnId: "turn_0" },
            work: {
              "c-fg": {
                call: { input: {}, toolName: "fg_op" },
                phase: {
                  approval: {
                    interactionId: "ask-fg-newer",
                    request: { kind: "approval", prompt: "Approve foreground op?" },
                  },
                  kind: "awaiting_approval",
                },
              },
            },
          },
        ],
        detached: [
          {
            callId: "c-bg-root",
            detached: true,
            kind: "builtin-durable",
            onSteer: "keep",
            state: {},
            task: {
              holdsTurn: true,
              status: "working",
              taskId: "task-bg-1",
              taskKind: "tool",
              toolName: "cm_root",
            },
            version: 1,
          },
        ],
        remembered: {},
      },
    },
    { deliveries: [{ deliveryId: "del-1", parts: [] }], message: "approve" },
  );

  expect(resolved?.answers).toEqual([
    expect.objectContaining({
      interactionId: "ask-fg-newer",
      optionId: "approve",
    }),
  ]);
  expect(resolved?.message).toBeUndefined();
});
