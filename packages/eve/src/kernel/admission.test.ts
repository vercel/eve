import { describe, expect, it } from "vitest";
import {
  canCoalesceFollowup,
  canCoalesceSteering,
  cancelsRunningTurn,
  classifyRepeatedStaleAnswers,
  isSteeringDelivery,
  isSteeringMessage,
  type AdmissionDelivery,
} from "#kernel/admission.js";
import { principalOf, type PrincipalAuth } from "#kernel/principal.js";

const alice: PrincipalAuth = {
  authenticator: "oauth",
  principalId: "alice",
  principalType: "user",
};
const bob: PrincipalAuth = { authenticator: "oauth", principalId: "bob", principalType: "user" };

function delivery(overrides: Partial<AdmissionDelivery> = {}): AdmissionDelivery {
  return {
    auth: alice,
    payloads: [{ message: "hello" }],
    ...overrides,
  };
}

describe("kernel/admission", () => {
  const turn = { callerCallId: "call_1", principal: principalOf(alice) };

  it("blocks subscription and MCP event channels from steering even when held on person", () => {
    const sub = delivery({
      deliveryMetadata: [{ channelKind: "channel-subscriptions" }],
      turnPolicy: "queue",
    });
    const mcp = delivery({
      deliveryMetadata: [{ channelKind: "mcp-events" }],
      turnPolicy: "queue",
    });
    expect(
      isSteeringDelivery(delivery({ turnPolicy: "queue" }), turn, { heldOnPerson: true }),
    ).toBe(true);
    expect(
      isSteeringDelivery(
        delivery({ deliveryMetadata: [{ channelKind: "slack" }], turnPolicy: "queue" }),
        turn,
        { heldOnPerson: true },
      ),
    ).toBe(true);
    for (const eventDelivery of [sub, mcp]) {
      expect(isSteeringDelivery(eventDelivery, turn, { heldOnPerson: true })).toBe(false);
      expect(isSteeringDelivery(eventDelivery, turn)).toBe(false);
      expect(isSteeringDelivery({ ...eventDelivery, turnPolicy: undefined }, turn)).toBe(false);
    }
  });

  it("lets another authenticated principal steer with retain policy unless paused", () => {
    const retained = delivery({ auth: bob, principalPolicy: "retain" });
    expect(isSteeringMessage(retained, turn)).toBe(true);
    expect(isSteeringMessage(retained, turn, { paused: true })).toBe(false);
    expect(isSteeringMessage(delivery({ auth: bob, principalPolicy: "match" }), turn)).toBe(false);
  });

  it("coalesces consecutive deliveries only for matching full auth context and callId", () => {
    const aliceWithAttrs: PrincipalAuth = {
      ...alice,
      attributes: { action_token: "tok-1", ref: "a" },
      subject: "sub-1",
    };
    expect(
      canCoalesceFollowup(alice, "call_1", {
        auth: alice,
        caller: { callId: "call_1" },
      }),
    ).toBe(true);
    expect(
      canCoalesceFollowup(alice, "call_1", {
        auth: alice,
        caller: { callId: "call_2" },
      }),
    ).toBe(false);
    expect(canCoalesceFollowup(alice, "call_1", { auth: bob })).toBe(false);
    expect(canCoalesceFollowup(null, undefined, { auth: null })).toBe(false);
    expect(
      canCoalesceFollowup(aliceWithAttrs, undefined, {
        auth: { ...aliceWithAttrs, attributes: { action_token: "tok-1", ref: "b" } },
      }),
    ).toBe(false);
    expect(
      canCoalesceFollowup(aliceWithAttrs, undefined, {
        auth: { ...aliceWithAttrs, subject: "sub-2" },
      }),
    ).toBe(false);
    expect(
      canCoalesceFollowup(aliceWithAttrs, undefined, {
        auth: { ...aliceWithAttrs, attributes: { ref: "a" } },
      }),
    ).toBe(false);
    expect(
      canCoalesceFollowup(aliceWithAttrs, undefined, {
        auth: { ...aliceWithAttrs, attributes: { ref: "a" } },
        preserveAuthAttributes: ["action_token"],
      }),
    ).toBe(true);
    expect(
      canCoalesceSteering(
        { auth: aliceWithAttrs },
        { auth: { ...aliceWithAttrs, attributes: { action_token: "tok-1", ref: "b" } } },
        turn,
      ),
    ).toBe(false);
    expect(
      canCoalesceSteering(
        { auth: aliceWithAttrs },
        {
          auth: { ...aliceWithAttrs, attributes: { ref: "a" } },
          preserveAuthAttributes: ["action_token"],
        },
        turn,
      ),
    ).toBe(true);
  });

  it("coalesces deliveries whose only difference is a listed per-event attribute", () => {
    const first: PrincipalAuth = { ...alice, attributes: { action_token: "tok-1", ref: "a" } };
    const nextToken: PrincipalAuth = { ...alice, attributes: { action_token: "tok-2", ref: "a" } };
    const nextTokenAndRef: PrincipalAuth = {
      ...alice,
      attributes: { action_token: "tok-2", ref: "b" },
    };
    const preserve = ["action_token"];
    expect(
      canCoalesceFollowup(first, undefined, { auth: nextToken, preserveAuthAttributes: preserve }),
    ).toBe(true);
    expect(
      canCoalesceSteering(
        { auth: first },
        { auth: nextToken, preserveAuthAttributes: preserve },
        turn,
      ),
    ).toBe(true);
    expect(
      canCoalesceFollowup(first, undefined, {
        auth: nextTokenAndRef,
        preserveAuthAttributes: preserve,
      }),
    ).toBe(false);
    expect(
      canCoalesceSteering(
        { auth: first },
        { auth: nextTokenAndRef, preserveAuthAttributes: preserve },
        turn,
      ),
    ).toBe(false);
    expect(canCoalesceFollowup(first, undefined, { auth: nextToken })).toBe(false);
    expect(canCoalesceSteering({ auth: first }, { auth: nextToken }, turn)).toBe(false);
  });

  it("decides turn cancellation for reset, clear, control turns, and targeted turnId cancels", () => {
    expect(cancelsRunningTurn({ kind: "reset" }, { control: true, expectedTurnId: "t1" })).toBe(
      true,
    );
    expect(cancelsRunningTurn({ kind: "clear" }, { control: true, expectedTurnId: "t1" })).toBe(
      false,
    );
    expect(cancelsRunningTurn({ kind: "clear" }, { control: false, expectedTurnId: "t1" })).toBe(
      true,
    );
    expect(
      cancelsRunningTurn(
        { kind: "cancel", turnId: "t1" },
        { control: false, expectedTurnId: "t1" },
      ),
    ).toBe(true);
    expect(
      cancelsRunningTurn(
        { kind: "cancel", turnId: null },
        { control: false, expectedTurnId: "t1" },
      ),
    ).toBe(true);
    expect(
      cancelsRunningTurn(
        { kind: "cancel", turnId: "t2" },
        { control: false, expectedTurnId: "t1" },
      ),
    ).toBe(false);
  });

  it("ignores repeated answers to previously answered interactions while awaiting a person, but keeps answers to unanswered closed interactions", () => {
    expect(
      classifyRepeatedStaleAnswers({
        awaitingPerson: true,
        currentDeliveryIds: [],
        deliveries: [{ deliveryId: "d-repeat", hasHistory: false, hasParts: false }],
        hasMessage: false,
        staleAnswers: [{ deliveryId: "d-repeat", previouslyAnswered: true }],
      }),
    ).toEqual({ action: "ignore", ignoredDeliveryIds: ["d-repeat"] });

    expect(
      classifyRepeatedStaleAnswers({
        awaitingPerson: true,
        currentDeliveryIds: ["d-live"],
        deliveries: [
          { deliveryId: "d-live", hasHistory: false, hasParts: false },
          { deliveryId: "d-repeat", hasHistory: false, hasParts: false },
        ],
        hasMessage: false,
        staleAnswers: [{ deliveryId: "d-repeat", previouslyAnswered: true }],
      }),
    ).toEqual({ action: "ignore", ignoredDeliveryIds: ["d-repeat"] });

    expect(
      classifyRepeatedStaleAnswers({
        awaitingPerson: true,
        currentDeliveryIds: [],
        hasMessage: true,
        staleAnswers: [{ deliveryId: "d-repeat", previouslyAnswered: true }],
      }),
    ).toEqual({ action: "convert_to_message" });

    expect(
      classifyRepeatedStaleAnswers({
        awaitingPerson: false,
        currentDeliveryIds: [],
        hasMessage: false,
        staleAnswers: [{ deliveryId: "d-repeat", previouslyAnswered: true }],
      }),
    ).toEqual({ action: "convert_to_message" });

    expect(
      classifyRepeatedStaleAnswers({
        awaitingPerson: true,
        currentDeliveryIds: [],
        hasMessage: false,
        staleAnswers: [{ deliveryId: "d-withdrawn", previouslyAnswered: false }],
      }),
    ).toEqual({ action: "convert_to_message" });
  });
});
