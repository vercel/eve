import { expect, it } from "vitest";

import { tablesOf } from "#internal/testing/session-machine.js";
import type { SessionEvent } from "#protocol/session-event.js";

import {
  convertStaleResponsesToUserMessage,
  dropStaleSessionLimitContinuationResponses,
} from "#harness/hitl/stale-responses.js";

const knownApproval = tablesOf([
  { data: {}, type: "session.started" },
  {
    data: { cause: { deliveryId: "d0" }, follows: null, turnId: "turn_0" },
    type: "turn.started",
  },
  {
    data: { owner: { turnId: "turn_0" }, runId: "run_0" },
    scope: { turnId: "turn_0" },
    type: "model.requested",
  },
  {
    data: {
      callId: "call-1",
      capability: { kind: "tool", name: "bash" },
      input: { command: "deploy --force" },
      owner: { runId: "run_0" },
    },
    scope: { turnId: "turn_0" },
    type: "call.requested",
  },
  {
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
  },
] as SessionEvent[]);

function submitted(interactionId: string, optionId: string) {
  return {
    deliveryId: "delivery-1",
    interactionId,
    optionId,
    responseId: `response-${interactionId}`,
  };
}

const settledApproval = tablesOf([
  { data: {}, type: "session.started" },
  {
    data: { cause: { deliveryId: "d0" }, follows: null, turnId: "turn_0" },
    type: "turn.started",
  },
  {
    data: { owner: { turnId: "turn_0" }, runId: "run_0" },
    scope: { turnId: "turn_0" },
    type: "model.requested",
  },
  {
    data: {
      callId: "call-1",
      capability: { kind: "tool", name: "bash" },
      input: { command: "deploy --force" },
      owner: { runId: "run_0" },
    },
    scope: { turnId: "turn_0" },
    type: "call.requested",
  },
  {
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
  },
  {
    data: { interactionId: "approval-1", outcome: "accepted" },
    scope: { turnId: "turn_0" },
    type: "interaction.settled",
  },
] as SessionEvent[]);

const unknown = tablesOf([]);

it("converts a stale approval into a non-authorizing user message", () => {
  const result = convertStaleResponsesToUserMessage({
    view: knownApproval,
    pendingRequestIds: new Set(),
    stepInput: {
      answers: [submitted("approval-1", "approve")],
    },
  });

  expect(result.kind).toBe("converted");
  if (result.kind !== "converted") {
    throw new Error("Expected the stale response to be converted.");
  }

  expect(result.displayMessage).toBe("Approve");
  expect(result.stepInput.answers).toBeUndefined();
  expect(result.stepInput.message).toEqual(
    expect.stringContaining('"prompt": "Approve tool call: bash"'),
  );
  expect(result.stepInput.message).toEqual(expect.stringContaining('"toolName": "bash"'));
  expect(result.stepInput.message).toEqual(expect.stringContaining('"label": "Approve"'));
  expect(result.stepInput.message).toEqual(
    expect.stringContaining("This does not authorize an earlier action"),
  );
});

it("converts an attributed stale approval using its option label", () => {
  const result = convertStaleResponsesToUserMessage({
    view: knownApproval,
    pendingRequestIds: new Set(),
    stepInput: {
      answers: [
        {
          ...submitted("approval-1", "approve"),
          responder: {
            attributes: {},
            authenticator: "test",
            principalId: "user-1",
            principalType: "user",
          },
        },
      ],
    },
  });

  expect(result.kind).toBe("converted");
  if (result.kind !== "converted") {
    throw new Error("Expected the stale response to be converted.");
  }

  expect(result.displayMessage).toBe("Approve");
  expect(result.stepInput.answers).toBeUndefined();
  expect(result.stepInput.message).toEqual(expect.stringContaining('"requestType": "approval"'));
});

it("keeps responses for pending requests structured while converting stale ones", () => {
  const result = convertStaleResponsesToUserMessage({
    view: unknown,
    pendingRequestIds: new Set(["question-2"]),
    stepInput: {
      answers: [submitted("question-2", "alpha"), submitted("question-1", "candidate")],
    },
  });

  expect(result.kind).toBe("converted");
  if (result.kind !== "converted") {
    throw new Error("Expected the stale response to be converted.");
  }

  expect(result.stepInput.answers).toEqual([submitted("question-2", "alpha")]);
  expect(result.stepInput.message).toEqual(expect.stringContaining("question-1"));
  expect(result.stepInput.message).not.toEqual(expect.stringContaining("question-2"));
});

it("keeps the non-authorization notice when request metadata is missing", () => {
  const result = convertStaleResponsesToUserMessage({
    view: unknown,
    pendingRequestIds: new Set(),
    stepInput: {
      answers: [submitted("approval-gone", "approve")],
    },
  });

  expect(result.kind).toBe("converted");
  if (result.kind !== "converted") {
    throw new Error("Expected the stale response to be converted.");
  }

  expect(result.displayMessage).toBe("approve");
  expect(result.stepInput.message).toEqual(expect.stringContaining("approval-gone"));
  expect(result.stepInput.message).toEqual(
    expect.stringContaining("This does not authorize an earlier action"),
  );
});

it("returns unchanged when every response matches the pending batch", () => {
  const stepInput = {
    answers: [submitted("approval-1", "approve")],
  };
  const result = convertStaleResponsesToUserMessage({
    view: knownApproval,
    pendingRequestIds: new Set(["approval-1"]),
    stepInput,
  });

  expect(result.kind).toBe("unchanged");
  expect(result.stepInput).toBe(stepInput);
});

it("drops a stale session-limit continuation answer and keeps the rest of the input", () => {
  const stepInput = dropStaleSessionLimitContinuationResponses({
    pendingRequestIds: new Set(),
    stepInput: {
      answers: [submitted("sess-1:0:limit:input:12", "deny")],
      message: "also do this",
    },
  });

  expect(stepInput?.answers).toBeUndefined();
  expect(stepInput?.message).toBe("also do this");
});

it("keeps pending and non-continuation responses while dropping stale continuation answers", () => {
  const stepInput = dropStaleSessionLimitContinuationResponses({
    pendingRequestIds: new Set(["question-1", "sess-1:0:limit:input:20"]),
    stepInput: {
      answers: [
        submitted("question-1", "candidate"),
        submitted("sess-1:0:limit:input:12", "approve"),
        submitted("sess-1:0:limit:input:20", "deny"),
      ],
    },
  });

  expect(stepInput?.answers).toEqual([
    submitted("question-1", "candidate"),
    submitted("sess-1:0:limit:input:20", "deny"),
  ]);
});

it("returns the input unchanged when nothing is dropped", () => {
  const stepInput = {
    answers: [submitted("question-1", "candidate")],
  };

  expect(
    dropStaleSessionLimitContinuationResponses({
      pendingRequestIds: new Set(),
      stepInput,
    }),
  ).toBe(stepInput);
});

it("converts remaining stale responses after the drop pass", () => {
  const pendingRequestIds = new Set<string>();
  const stepInput = dropStaleSessionLimitContinuationResponses({
    pendingRequestIds,
    stepInput: {
      answers: [submitted("question-1", "candidate"), submitted("sess-1:0:limit:input:12", "deny")],
    },
  });
  const result = convertStaleResponsesToUserMessage({
    view: unknown,
    pendingRequestIds,
    stepInput,
  });

  expect(result.kind).toBe("converted");
  if (result.kind !== "converted") {
    throw new Error("Expected the stale response to be converted.");
  }

  expect(result.stepInput.answers).toBeUndefined();
  expect(result.stepInput.message).toEqual(expect.stringContaining("question-1"));
  expect(result.stepInput.message).not.toEqual(expect.stringContaining("limit:input"));
});

it("drops a repeated answer to a settled approval while another request is pending", () => {
  const result = convertStaleResponsesToUserMessage({
    view: settledApproval,
    pendingRequestIds: new Set(["approval-2"]),
    stepInput: {
      answers: [submitted("approval-1", "approve")],
      deliveries: [{ deliveryId: "delivery-1", parts: [] }],
    },
  });

  expect(result).toEqual({
    ignoredDeliveryIds: ["delivery-1"],
    kind: "unchanged",
    stepInput: undefined,
  });
});

it("drops a repeated answer and keeps a pending answer without converting to text", () => {
  const result = convertStaleResponsesToUserMessage({
    view: settledApproval,
    pendingRequestIds: new Set(["approval-2"]),
    stepInput: {
      answers: [
        { ...submitted("approval-1", "approve"), deliveryId: "delivery-repeat" },
        { ...submitted("approval-2", "approve"), deliveryId: "delivery-current" },
      ],
      deliveries: [
        { deliveryId: "delivery-repeat", parts: [] },
        { deliveryId: "delivery-current", parts: [] },
      ],
    },
  });

  expect(result).toEqual({
    ignoredDeliveryIds: ["delivery-repeat"],
    kind: "unchanged",
    stepInput: {
      answers: [{ ...submitted("approval-2", "approve"), deliveryId: "delivery-current" }],
      deliveries: [{ deliveryId: "delivery-current", parts: [] }],
    },
  });
});

it("keeps converting a repeated answer when accompanied by a user message", () => {
  const result = convertStaleResponsesToUserMessage({
    view: settledApproval,
    pendingRequestIds: new Set(["approval-2"]),
    stepInput: {
      answers: [submitted("approval-1", "approve")],
      message: "Stop and check staging first.",
    },
  });

  expect(result.kind).toBe("converted");
  if (result.kind !== "converted") {
    throw new Error("Expected the stale response with a user message to be converted.");
  }
  expect(result.displayMessage).toBe("Stop and check staging first.\n\nApprove");
  expect(result.stepInput.message).toEqual(
    expect.stringContaining("Stop and check staging first."),
  );
});

it("keeps a delivery carrying both a repeated answer and a pending answer", () => {
  const result = convertStaleResponsesToUserMessage({
    view: settledApproval,
    pendingRequestIds: new Set(["approval-2"]),
    stepInput: {
      answers: [submitted("approval-1", "approve"), submitted("approval-2", "approve")],
      deliveries: [{ deliveryId: "delivery-1", parts: [] }],
    },
  });

  expect(result).toEqual({
    kind: "unchanged",
    stepInput: {
      answers: [submitted("approval-2", "approve")],
      deliveries: [{ deliveryId: "delivery-1", parts: [] }],
    },
  });
});

it("drops accompanying metadata on a pure repeated-answer delivery", () => {
  const result = convertStaleResponsesToUserMessage({
    view: settledApproval,
    pendingRequestIds: new Set(["approval-2"]),
    stepInput: {
      answers: [submitted("approval-1", "approve")],
      context: ["extra context"],
      deliveries: [{ deliveryId: "delivery-1", parts: [] }],
    },
  });

  expect(result).toEqual({
    ignoredDeliveryIds: ["delivery-1"],
    kind: "unchanged",
    stepInput: undefined,
  });
});
