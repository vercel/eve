import { describe, expect, it } from "vitest";
import {
  activeStepAdmission,
  canCoalesceFollowup,
  cancelsRunningTurn,
  classifyRepeatedStaleAnswers,
  isSteeringDelivery,
  isSteeringMessage,
  type AdmissionDelivery,
} from "#kernel/admission.js";
import {
  admissionKeyOf,
  admissionScopeOfKey,
  principalOf,
  type PrincipalAuth,
} from "#kernel/principal.js";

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

  it("coalesces consecutive deliveries only for matching non-anonymous principal and callId", () => {
    expect(
      canCoalesceFollowup(principalOf(alice), "call_1", {
        auth: alice,
        caller: { callId: "call_1" },
      }),
    ).toBe(true);
    expect(
      canCoalesceFollowup(principalOf(alice), "call_1", {
        auth: alice,
        caller: { callId: "call_2" },
      }),
    ).toBe(false);
    expect(canCoalesceFollowup(principalOf(alice), "call_1", { auth: bob })).toBe(false);
    expect(canCoalesceFollowup("anonymous", undefined, { auth: null })).toBe(false);
  });

  describe("admission scope", () => {
    const scopedA: PrincipalAuth = { ...alice, scope: "origin-a" };
    const scopedB: PrincipalAuth = { ...alice, scope: "origin-b" };
    const scopedTurn = { callerCallId: undefined, principal: admissionKeyOf(scopedA) };

    it("keeps the principal scope-free and the admission key scoped", () => {
      expect(principalOf(scopedA)).toBe(principalOf(alice));
      expect(admissionKeyOf(alice)).toBe(principalOf(alice));
      expect(admissionKeyOf(scopedA)).not.toBe(admissionKeyOf(alice));
      expect(admissionKeyOf(scopedA)).not.toBe(admissionKeyOf(scopedB));
      expect(admissionKeyOf(scopedA)).toBe(admissionKeyOf({ ...alice, scope: "origin-a" }));
      expect(admissionKeyOf({ ...scopedA, principalType: "anonymous" })).toBe("anonymous");
      expect(admissionKeyOf(null)).toBe("anonymous");
    });

    it("steers only deliveries of the same principal and the same scope", () => {
      expect(isSteeringDelivery(delivery({ auth: scopedA }), scopedTurn)).toBe(true);
      expect(isSteeringDelivery(delivery({ auth: scopedB }), scopedTurn)).toBe(false);
      expect(isSteeringDelivery(delivery({ auth: alice }), scopedTurn)).toBe(false);
      expect(isSteeringDelivery(delivery({ auth: scopedA }), turn)).toBe(false);
      expect(
        isSteeringDelivery(delivery({ auth: scopedB }), scopedTurn, { heldOnPerson: true }),
      ).toBe(false);
      expect(isSteeringDelivery(delivery({ auth: alice }), turn)).toBe(true);
    });

    it.each(["match", "retain"] as const)(
      "keeps scopes apart under %s policy for one poster",
      (principalPolicy) => {
        const steers = (auth: PrincipalAuth, turnAuth: PrincipalAuth, options = {}) =>
          isSteeringDelivery(
            delivery({ auth, principalPolicy }),
            { callerCallId: undefined, principal: admissionKeyOf(turnAuth) },
            options,
          );
        expect(steers(scopedB, scopedA)).toBe(false);
        expect(steers(scopedA, alice)).toBe(false);
        expect(steers(alice, scopedA)).toBe(false);
        expect(steers(scopedA, scopedA)).toBe(true);
        expect(steers(scopedB, scopedA, { heldOnPerson: true })).toBe(false);
        expect(
          activeStepAdmission({ auth: scopedB, principalPolicy }, scopedA, [], undefined),
        ).toBe("queue");
        expect(
          activeStepAdmission({ auth: scopedA, principalPolicy }, scopedA, [], undefined),
        ).toBe("steer");
      },
    );

    it("keeps scopes apart for another principal under retain", () => {
      const bobA: PrincipalAuth = { ...bob, scope: "origin-a" };
      const bobB: PrincipalAuth = { ...bob, scope: "origin-b" };
      const retained = (auth: PrincipalAuth, turnAuth: PrincipalAuth, paused = false) =>
        isSteeringDelivery(
          delivery({ auth, principalPolicy: "retain" }),
          { callerCallId: undefined, principal: admissionKeyOf(turnAuth) },
          { paused },
        );
      expect(retained(bobB, scopedA)).toBe(false);
      expect(retained(bob, scopedA)).toBe(false);
      expect(retained(bobA, alice)).toBe(false);
      expect(retained(bobA, scopedA)).toBe(true);
      expect(retained(bobA, scopedA, true)).toBe(false);
      expect(retained(bob, alice)).toBe(true);
      expect(retained(bob, alice, true)).toBe(false);
    });

    it("reads the scope back out of an admission key", () => {
      expect(admissionScopeOfKey(admissionKeyOf(scopedA))).toBe("origin-a");
      expect(admissionScopeOfKey(admissionKeyOf({ ...alice, scope: "a\nb" }))).toBe("a\nb");
      expect(admissionScopeOfKey(admissionKeyOf(alice))).toBeUndefined();
      expect(admissionScopeOfKey(admissionKeyOf(null))).toBeUndefined();
    });

    it("coalesces followups only within one scope", () => {
      const first = admissionKeyOf(scopedA);
      expect(canCoalesceFollowup(first, undefined, { auth: scopedA })).toBe(true);
      expect(canCoalesceFollowup(first, undefined, { auth: scopedB })).toBe(false);
      expect(canCoalesceFollowup(first, undefined, { auth: alice })).toBe(false);
      expect(canCoalesceFollowup(principalOf(alice), undefined, { auth: scopedA })).toBe(false);
      expect(canCoalesceFollowup(principalOf(alice), undefined, { auth: alice })).toBe(true);
    });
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
