import { describe, expect, it } from "vitest";

import { createPhotonIMessageAdapter, defaultPhotonAuth, photonIMessageChannel } from "./index.js";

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

  it("constructs an eve channel synchronously with default OIDC webhook verification and tapbackTool", () => {
    const adapter = createPhotonIMessageAdapter({
      credentials: () => ({ projectId: "test-project", projectSecret: "test-secret" }),
    });
    expect(adapter).toBeDefined();

    let capturedAdapter: unknown;
    const channel = photonIMessageChannel({
      adapter: (base) => {
        capturedAdapter = base;
        return base;
      },
      credentials: () => ({ projectId: "test-project", projectSecret: "test-secret" }),
    });
    expect(channel).toBeDefined();
    expect(channel.routes.length).toBeGreaterThan(0);
    expect(typeof (capturedAdapter as { rehydrateAttachment?: unknown }).rehydrateAttachment).toBe(
      "function",
    );
    expect(channel.tapbackTool()).toBeDefined();
  });
});
