import { expect, it } from "vitest";
import { planAdmission } from "#execution/session/delivery-facts.js";
import { admitDeliveries } from "#harness/session-machine/deliveries.js";

const admittedFacts = (admission: ReturnType<typeof planAdmission>) =>
  admitDeliveries(admission.deliveries);
import { attachClientContext } from "#shared/client-context.js";

it.each([
  { status: undefined, facts: ["delivery.admitted", "delivery.settled"] },
  { status: "admitted" as const, facts: ["delivery.settled"] },
  { status: "settled" as const, facts: [] },
])("settles an ignored delivery once when its recorded status is $status", ({ status, facts }) => {
  const payload = {};
  const admission = planAdmission({
    channelKind: "channel:test",
    status: () => status,
    delivery: {
      kind: "deliver",
      auth: null,
      payloads: [payload],
      deliveryMetadata: [
        {
          channelKind: "channel:test",
          channelName: "test",
          deliveryId: "ignored",
          payloadIndex: 0,
        },
      ],
    },
    payloads: [{ payload, input: undefined }],
  });
  expect(admittedFacts(admission).map((fact) => fact.type)).toEqual(facts);
  expect(admission.inputs).toEqual([]);
});

it("takes answer provenance from admission, not helper fields returned by a delivery hook", () => {
  const alice = {
    authenticator: "test",
    principalId: "alice",
    principalType: "user",
    attributes: {},
  };
  const payload = {};
  const answer = {
    interactionId: "review",
    optionId: "approve",
    text: "Proceed.",
    responder: { ...alice, principalId: "bob" },
    deliveryId: "earlier-delivery",
    responseId: "earlier-response",
  };
  const admitted = planAdmission({
    channelKind: "channel:test",
    delivery: {
      kind: "deliver",
      auth: alice,
      payloads: [payload],
      deliveryMetadata: [
        { channelKind: "channel:test", channelName: "test", deliveryId: "answer", payloadIndex: 0 },
      ],
    },
    payloads: [{ payload, input: { answers: [answer] } }],
  });
  expect(admittedFacts(admitted)[0]).toMatchObject({
    type: "delivery.admitted",
    data: { principal: { id: "alice", type: "user" } },
  });
  expect(admitted.inputs[0]?.answers).toEqual([
    {
      interactionId: "review",
      optionId: "approve",
      text: "Proceed.",
      deliveryId: "answer",
      responseId: "response_answer_0",
    },
  ]);
});

it("keeps turn context a server's onMessage supplied out of the public admission fact", () => {
  const payload = attachClientContext({}, ["Verified plan: hobby"]);
  const admitted = planAdmission({
    channelKind: "eve",
    delivery: {
      kind: "deliver",
      auth: null,
      payloads: [payload],
      deliveryMetadata: [
        { channelKind: "eve", channelName: "eve", deliveryId: "message", payloadIndex: 0 },
      ],
    },
    payloads: [{ payload, input: { message: "What plan am I on?" } }],
  });
  expect(admittedFacts(admitted).map((fact) => fact.type)).toEqual(["delivery.admitted"]);
  expect(JSON.stringify(admittedFacts(admitted))).not.toContain("Verified plan");
});

it("records source.channelName and structured payload metadata on delivery.admitted", () => {
  const payload = { message: "Check PR", metadata: { event: "pr.opened", prNumber: 42 } };
  const admitted = planAdmission({
    channelKind: "channel-subscriptions",
    delivery: {
      kind: "deliver",
      auth: null,
      payloads: [payload],
      deliveryMetadata: [
        {
          channelKind: "channel-subscriptions",
          channelName: "github",
          deliveryId: "sub-1",
          payloadIndex: 0,
        },
      ],
    },
    payloads: [{ payload, input: { message: "Check PR" } }],
  });
  expect(admittedFacts(admitted)[0]).toMatchObject({
    data: {
      deliveryId: "sub-1",
      metadata: { event: "pr.opened", prNumber: 42 },
      source: { channel: "channel-subscriptions", channelName: "github" },
    },
    type: "delivery.admitted",
  });
});
