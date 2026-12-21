import { describe, expect, it } from "vitest";

import {
  checkQuestionResponder,
  REQUESTER_ONLY_FEEDBACK,
  REQUESTER_ONLY_QUESTION_FEEDBACK,
  requesterIdentity,
  requesterOnlyResponse,
  sameResponder,
  UNAUTHENTICATED_QUESTION_FEEDBACK,
} from "#approval/requester-only.js";
import type { SessionAuthContext } from "#shared/session-types.js";

const alice: SessionAuthContext = {
  attributes: {},
  authenticator: "slack",
  issuer: "team-1",
  principalId: "U_ALICE",
  principalType: "user",
};

const bob: SessionAuthContext = {
  attributes: {},
  authenticator: "slack",
  issuer: "team-1",
  principalId: "U_BOB",
  principalType: "user",
};

describe("requesterOnlyResponse", () => {
  it("allows the requester and rejects any other responder or issuer", () => {
    expect(sameResponder(alice, { ...alice })).toBe(true);
    expect(sameResponder(alice, bob)).toBe(false);
    expect(sameResponder(alice, { ...alice, issuer: "team-2" })).toBe(false);

    expect(
      requesterOnlyResponse({
        request: { callId: "c1", interactionId: "i1", principal: alice, toolName: "deploy" },
        response: { decision: "approve", principal: alice },
      }),
    ).toEqual({ status: "allowed" });

    expect(
      requesterOnlyResponse({
        request: { callId: "c1", interactionId: "i1", principal: alice, toolName: "deploy" },
        response: { decision: "approve", principal: bob },
      }),
    ).toEqual({ reason: REQUESTER_ONLY_FEEDBACK, status: "rejected" });

    expect(
      requesterOnlyResponse({
        request: { callId: "c1", interactionId: "i1", principal: alice, toolName: "deploy" },
        response: { decision: "approve", principal: { ...alice, issuer: "team-2" } },
      }),
    ).toEqual({ reason: REQUESTER_ONLY_FEEDBACK, status: "rejected" });
  });

  it("allows any responder when the original request had no principal", () => {
    expect(
      requesterOnlyResponse({
        request: { callId: "c1", interactionId: "i1", principal: null, toolName: "deploy" },
        response: { decision: "approve", principal: bob },
      }),
    ).toEqual({ status: "allowed" });
  });
});

describe("checkQuestionResponder", () => {
  const anonymous: SessionAuthContext = {
    attributes: {},
    authenticator: "http",
    principalId: "anon-1",
    principalType: "anonymous",
  };

  it("normalizes anonymous or missing principals to null and strips attributes", () => {
    expect(requesterIdentity(null)).toBeNull();
    expect(requesterIdentity(undefined)).toBeNull();
    expect(requesterIdentity(anonymous)).toBeNull();
    const aliceWithAttributes: SessionAuthContext = { ...alice, attributes: { role: "admin" } };
    expect(requesterIdentity(aliceWithAttributes)).toEqual({
      authenticator: "slack",
      issuer: "team-1",
      principalId: "U_ALICE",
      principalType: "user",
    });
  });

  it("allows the requester and rejects other users, issuers, or unauthenticated responders", () => {
    expect(checkQuestionResponder(alice, { ...alice })).toEqual({ status: "allowed" });
    expect(checkQuestionResponder(alice, bob)).toEqual({
      reason: REQUESTER_ONLY_QUESTION_FEEDBACK,
      status: "rejected",
    });
    expect(checkQuestionResponder(alice, { ...alice, issuer: "team-2" })).toEqual({
      reason: REQUESTER_ONLY_QUESTION_FEEDBACK,
      status: "rejected",
    });
    expect(checkQuestionResponder(alice, null)).toEqual({
      reason: UNAUTHENTICATED_QUESTION_FEEDBACK,
      status: "rejected",
    });
    expect(checkQuestionResponder(alice, anonymous)).toEqual({
      reason: UNAUTHENTICATED_QUESTION_FEEDBACK,
      status: "rejected",
    });
  });

  it("allows any responder when the question has no authenticated requester", () => {
    expect(checkQuestionResponder(null, bob)).toEqual({ status: "allowed" });
    expect(checkQuestionResponder(undefined, null)).toEqual({ status: "allowed" });
    expect(checkQuestionResponder(anonymous, bob)).toEqual({ status: "allowed" });
  });
});
