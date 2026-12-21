import { describe, expect, it } from "vitest";

import { parseRelay } from "#harness/hitl/relays.js";

describe("parseRelay", () => {
  const remote = { name: "deployer", sessionId: "child-session", url: "https://child.example.com" };

  it("keeps the protocol a remote child speaks, so its answers go back in that protocol", () => {
    expect(
      parseRelay({
        childContinuationToken: "child-hook",
        remote: { ...remote, earlierProtocol: 2 },
      }),
    ).toEqual({ childContinuationToken: "child-hook", remote: { ...remote, earlierProtocol: 2 } });
    expect(parseRelay({ childContinuationToken: "child-hook", remote })).toEqual({
      childContinuationToken: "child-hook",
      remote,
    });
  });

  it("keeps a route whose stored receipts are unreadable, without them", () => {
    for (const receipts of [["d-1"], { "receipt-1": 7 }, "receipt-1"]) {
      expect(parseRelay({ childContinuationToken: "child-hook", remote, receipts })).toEqual({
        childContinuationToken: "child-hook",
        remote,
      });
    }
  });

  it("refuses a stored protocol that is not a version", () => {
    for (const earlierProtocol of ["2", 2.5, null]) {
      expect(
        parseRelay({
          childContinuationToken: "child-hook",
          remote: { ...remote, earlierProtocol },
        }),
      ).toBeUndefined();
    }
  });

  it("keeps a workflow ask route's requester identity and rejects malformed requester values", () => {
    const requester = {
      authenticator: "slack",
      issuer: "team-1",
      principalId: "U_ALICE",
      principalType: "user",
    };
    expect(
      parseRelay({
        childContinuationToken: "ask-1",
        workflowAsk: { control: "hook-1", requester },
      }),
    ).toEqual({
      childContinuationToken: "ask-1",
      workflowAsk: { control: "hook-1", requester },
    });
    expect(
      parseRelay({
        childContinuationToken: "ask-1",
        workflowAsk: { control: "hook-1", requester: null },
      }),
    ).toEqual({
      childContinuationToken: "ask-1",
      workflowAsk: { control: "hook-1", requester: null },
    });
    expect(
      parseRelay({
        childContinuationToken: "ask-1",
        workflowAsk: { control: "hook-1" },
      }),
    ).toEqual({
      childContinuationToken: "ask-1",
      workflowAsk: { control: "hook-1" },
    });
    expect(
      parseRelay({
        childContinuationToken: "ask-1",
        workflowAsk: { control: "hook-1", requester: { authenticator: "slack" } },
      }),
    ).toBeUndefined();
  });
});
