import { describe, expect, it } from "vitest";
import {
  ANONYMOUS_PRINCIPAL,
  continueTurnAuth,
  principalOf,
  resolvePostDeliverPrincipal,
  resolvePreDeliverPrincipal,
  steeredByAfter,
  taintSteeredBy,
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

  it("replaces claims wholesale by default and preserves only opted-in keys for non-anonymous same-principal steering", () => {
    const aliceWithClaims: PrincipalAuth = {
      ...auth("alice"),
      attributes: {
        action_token: "tok-1",
        "eve:forwarded-by": "router",
        role: "admin",
        user_id: "U1",
      },
    };
    const downgraded: PrincipalAuth = { ...auth("alice"), attributes: { user_id: "U1" } };
    expect(continueTurnAuth(aliceWithClaims, downgraded)).toBe(downgraded);

    expect(continueTurnAuth(aliceWithClaims, downgraded, "match", ["action_token"])).toEqual({
      ...downgraded,
      attributes: { action_token: "tok-1", user_id: "U1" },
    });

    const refreshedToken: PrincipalAuth = {
      ...auth("alice"),
      attributes: { action_token: "tok-2", user_id: "U1" },
    };
    expect(continueTurnAuth(aliceWithClaims, refreshedToken, "match", ["action_token"])).toBe(
      refreshedToken,
    );

    expect(
      continueTurnAuth(aliceWithClaims, downgraded, "match", [
        "__proto__",
        "eve:forwarded-by",
        "action_token",
      ]),
    ).toEqual({
      ...downgraded,
      attributes: { action_token: "tok-1", user_id: "U1" },
    });

    const anonOne: PrincipalAuth = {
      ...auth("anon-1", "anonymous"),
      attributes: { action_token: "secret" },
    };
    const anonTwo: PrincipalAuth = { ...auth("anon-2", "anonymous"), attributes: {} };
    expect(continueTurnAuth(anonOne, anonTwo, "match", ["action_token"])).toBe(anonTwo);
  });

  it("carries preserveAuthAttributes mid-turn but replaces wholesale between turns", () => {
    const previous: PrincipalAuth = {
      ...auth("alice"),
      attributes: { action_token: "tok-1", role: "admin" },
    };
    const incoming: PrincipalAuth = { ...auth("alice"), attributes: { message_ts: "1.2" } };
    const run = (startedBetweenTurns: boolean) => {
      const base = {
        deliveryAuth: incoming,
        deliverySteeredBy: undefined,
        hasDelivery: true,
        preserveAuthAttributes: ["action_token"],
        principalPolicy: "match" as const,
        previousAuth: previous,
        previousSteeredBy: undefined,
        sessionStarted: true,
        startedBetweenTurns,
      };
      const pre = resolvePreDeliverPrincipal({
        ...base,
        hasMessagePayload: true,
        hasOpenApproval: false,
      });
      const post = resolvePostDeliverPrincipal({
        ...base,
        currentAuth: pre.turnAuth,
        deferCallerSteeredClear: pre.deferCallerSteeredClear,
        hadInitiator: true,
        hasAnswers: false,
        ignoredActiveDelivery: false,
        resolvedHasMessage: true,
      });
      return { post: post.turnAuth, pre: pre.turnAuth };
    };

    const expectedPreserved = {
      ...incoming,
      attributes: { action_token: "tok-1", message_ts: "1.2" },
    };
    expect(run(false)).toEqual({ post: expectedPreserved, pre: expectedPreserved });
    const between = run(true);
    expect(between.pre).toBe(incoming);
    expect(between.post).toBe(incoming);
  });

  it("taints steeredBy when another authenticated user answers a question without changing turnAuth or clearing prior taints", () => {
    const alice = auth("alice");
    const bob = auth("bob");
    const carol = auth("carol");

    expect(taintSteeredBy([], alice, bob)).toEqual([bob]);
    expect(taintSteeredBy([bob], alice, alice)).toEqual([bob]);
    expect(taintSteeredBy([bob], alice, carol)).toEqual([bob, carol]);
    expect(taintSteeredBy([], null, bob)).toEqual([]);

    const questionPost = resolvePostDeliverPrincipal({
      currentAuth: alice,
      deferCallerSteeredClear: false,
      deliveryAuth: bob,
      deliverySteeredBy: undefined,
      hadInitiator: true,
      hasAnswers: true,
      hasQuestionAnswers: true,
      hasDelivery: true,
      ignoredActiveDelivery: false,
      principalPolicy: "match",
      previousAuth: alice,
      previousSteeredBy: [],
      resolvedHasMessage: false,
      sessionStarted: true,
      startedBetweenTurns: false,
    });
    expect(questionPost.turnAuth).toBe(alice);
    expect(questionPost.steeredBy).toEqual([bob]);

    const approvalPost = resolvePostDeliverPrincipal({
      currentAuth: alice,
      deferCallerSteeredClear: false,
      deliveryAuth: bob,
      deliverySteeredBy: undefined,
      hadInitiator: true,
      hasAnswers: true,
      hasQuestionAnswers: false,
      hasDelivery: true,
      ignoredActiveDelivery: false,
      principalPolicy: "match",
      previousAuth: alice,
      previousSteeredBy: [],
      resolvedHasMessage: false,
      sessionStarted: true,
      startedBetweenTurns: false,
    });
    expect(approvalPost.turnAuth).toBe(alice);
    expect(approvalPost.steeredBy).toEqual([]);
  });
});
