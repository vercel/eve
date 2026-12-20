import { describe, expect, it } from "vitest";

import { defaultPhotonAuth, photonIMessageChannel } from "./index.js";

describe("@eve/channel-photon", () => {
  it("projects author identity in defaultPhotonAuth", () => {
    expect(
      defaultPhotonAuth({
        author: {
          fullName: "Alice",
          isBot: false,
          isMe: false,
          userId: "+15551234567",
          userName: "alice",
        },
      }),
    ).toEqual({
      attributes: { user_name: "alice" },
      authenticator: "photon-imessage",
      issuer: "photon",
      principalId: "photon:+15551234567",
      principalType: "user",
      subject: "+15551234567",
    });
  });

  it("constructs an eve channel synchronously via @photon-ai/chat-adapter-imessage", () => {
    const channel = photonIMessageChannel({
      credentials: () => ({ projectId: "test-project", projectSecret: "test-secret" }),
      webhookSecret: "test-secret",
    });
    expect(channel).toBeDefined();
    expect(channel.routes.length).toBeGreaterThan(0);
  });
});
