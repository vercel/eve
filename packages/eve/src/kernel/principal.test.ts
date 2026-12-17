import { describe, expect, it } from "vitest";
import {
  ANONYMOUS_PRINCIPAL,
  continueTurnAuth,
  principalOf,
  resolvePostDeliverPrincipal,
  resolvePreDeliverPrincipal,
  steeredByAfter,
  type PrincipalAuth,
} from "#kernel/principal.js";

function auth(id: string, type = "user"): PrincipalAuth {
  return { authenticator: "oauth", principalId: id, principalType: type };
}

describe("kernel/principal", () => {
  it("normalizes anonymous and authenticated principals deterministically", () => {
    expect(principalOf(undefined)).toBe(ANONYMOUS_PRINCIPAL);
    expect(principalOf(null)).toBe(ANONYMOUS_PRINCIPAL);
    expect(principalOf(auth("anon", "anonymous"))).toBe(ANONYMOUS_PRINCIPAL);
    expect(principalOf(auth("alice"))).not.toBe(principalOf(auth("bob")));
  });

  it("enforces principal matching on active turns unless policy is retain", () => {
    const alice = auth("alice");
    const bob = auth("bob");
    expect(continueTurnAuth(alice, alice, "match")).toBe(alice);
    expect(continueTurnAuth(alice, bob, "retain")).toBe(alice);
    expect(() => continueTurnAuth(alice, bob, "match")).toThrow(/another principal/i);
  });

  it("never lets a continuation change the scope of a running turn", () => {
    const alice = auth("alice");
    const bob = auth("bob");
    const scopedA = { ...alice, scope: "origin-a" };
    const scopedB = { ...alice, scope: "origin-b" };
    const another = /another principal/i;
    for (const policy of ["match", "retain"] as const) {
      expect(() => continueTurnAuth(scopedA, scopedB, policy)).toThrow(another);
      expect(() => continueTurnAuth(scopedA, alice, policy)).toThrow(another);
      expect(() => continueTurnAuth(alice, scopedA, policy)).toThrow(another);
      expect(continueTurnAuth(scopedA, scopedA, policy)).toBe(scopedA);
    }
    expect(() => continueTurnAuth(scopedA, { ...bob, scope: "origin-b" }, "retain")).toThrow(
      another,
    );
    expect(() => continueTurnAuth(scopedA, bob, "retain")).toThrow(another);
    const sameScopeBob = { ...bob, scope: "origin-a" };
    expect(continueTurnAuth(scopedA, sameScopeBob, "retain")).toBe(scopedA);
    expect(continueTurnAuth(alice, bob, "retain")).toBe(alice);
    expect(continueTurnAuth(alice, alice, "retain")).toBe(alice);
  });

  it("tracks steeredBy principals and clears when the caller resumes", () => {
    const alice = auth("alice");
    const bob = auth("bob");
    const anonymous = auth("anon", "anonymous");
    const steered = steeredByAfter([], alice, bob);
    expect(steered).toEqual([bob]);
    expect(steeredByAfter(steered, alice, undefined)).toBe(steered);
    expect(steeredByAfter(steered, alice, null)).toBe(steered);
    expect(steeredByAfter(steered, null, anonymous)).toBe(steered);
    expect(steeredByAfter(steered, anonymous, anonymous)).toBe(steered);
    expect(steeredByAfter(steered, alice, bob)).toBe(steered);
    expect(steeredByAfter(steered, alice, alice)).toEqual([]);
  });

  it("defers clearing steeredBy when the caller messages during an open approval", () => {
    const alice = auth("alice");
    const bob = auth("bob");
    const pre = resolvePreDeliverPrincipal({
      deliveryAuth: alice,
      deliverySteeredBy: undefined,
      hasDelivery: true,
      hasMessagePayload: true,
      hasOpenApproval: true,
      principalPolicy: "match",
      previousAuth: alice,
      previousSteeredBy: [bob],
      sessionStarted: true,
      startedBetweenTurns: false,
    });
    expect(pre.deferCallerSteeredClear).toBe(true);
    expect(pre.steeredBy).toEqual([bob]);

    const post = resolvePostDeliverPrincipal({
      currentAuth: pre.turnAuth,
      deferCallerSteeredClear: pre.deferCallerSteeredClear,
      deliveryAuth: alice,
      deliverySteeredBy: undefined,
      hadInitiator: true,
      hasAnswers: false,
      hasDelivery: true,
      ignoredActiveDelivery: false,
      principalPolicy: "match",
      previousAuth: alice,
      previousSteeredBy: [bob],
      resolvedHasMessage: true,
      sessionStarted: true,
      startedBetweenTurns: false,
    });
    expect(post.shouldDeferCallerClear).toBe(true);
    expect(post.steeredBy).toEqual([bob]);
  });

  it("preserves turn owner auth and clears new initiator when delivery is an attributed answer", () => {
    const alice = auth("alice");
    const bob = auth("bob");
    const post = resolvePostDeliverPrincipal({
      currentAuth: bob,
      deferCallerSteeredClear: false,
      deliveryAuth: bob,
      deliverySteeredBy: undefined,
      hadInitiator: false,
      hasAnswers: true,
      hasDelivery: true,
      ignoredActiveDelivery: false,
      principalPolicy: "match",
      previousAuth: alice,
      previousSteeredBy: [bob],
      resolvedHasMessage: false,
      sessionStarted: true,
      startedBetweenTurns: true,
    });
    expect(post.turnAuth).toBe(alice);
    expect(post.clearInitiator).toBe(true);
    expect(post.steeredBy).toEqual([]);
  });
});
