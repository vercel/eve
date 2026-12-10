import { describe, expect, it } from "vitest";

import {
  REQUESTER_ONLY_FEEDBACK,
  requesterOnlyResponse,
  sameResponder,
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
