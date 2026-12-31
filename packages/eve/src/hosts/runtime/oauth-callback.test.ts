import { describe, expect, it, vi } from "vitest";

import { directSessionSignInHookToken } from "#execution/callback-hook-tokens.js";
import {
  extractSessionIdFromAuthHookToken,
  handleRuntimeOAuthCallback,
} from "#hosts/runtime/oauth-callback.js";
import { sessionCommandHookToken, sessionInboxHookToken } from "#shared/session-inbox-address.js";

describe("extractSessionIdFromAuthHookToken", () => {
  it("extracts sessionId from per-attempt direct session sign-in tokens including colons", () => {
    const token = directSessionSignInHookToken("tenant:session:1", "abcdef0123456789");
    expect(extractSessionIdFromAuthHookToken(token)).toBe("tenant:session:1");
  });

  it("rejects deterministic session inbox tokens and malformed sign-in tokens", () => {
    expect(
      extractSessionIdFromAuthHookToken(sessionInboxHookToken(sessionCommandHookToken("sess-1"))),
    ).toBeUndefined();
    expect(extractSessionIdFromAuthHookToken("eve:sign-in:v1:0b1c2d3e")).toBeUndefined();
    expect(extractSessionIdFromAuthHookToken("eve:sign-in:v1:session:sess-1")).toBeUndefined();
    expect(
      extractSessionIdFromAuthHookToken("eve:sign-in:v1:session:sess-1:shortsecret"),
    ).toBeUndefined();
    expect(
      extractSessionIdFromAuthHookToken("eve:sign-in:v1:session:sess-1:../bad"),
    ).toBeUndefined();
  });
});

describe("handleRuntimeOAuthCallback", () => {
  it("returns 404 for deterministic inbox tokens without querying the backend", async () => {
    const hasPendingSignIn = vi.fn(async () => true);
    const deliverAuthorizationCallback = vi.fn(async () => {});
    const backend = {
      deliverAuthorizationCallback,
      hasPendingSignIn,
    };
    const deterministic = sessionInboxHookToken(sessionCommandHookToken("sess-1"));

    const response = await handleRuntimeOAuthCallback(
      new Request("https://app.example/callback?code=abc"),
      { attemptId: "attempt-1", name: "crm", token: deterministic },
      backend,
    );

    expect(response.status).toBe(404);
    expect(hasPendingSignIn).not.toHaveBeenCalled();
    expect(deliverAuthorizationCallback).not.toHaveBeenCalled();
  });

  it("passes the token to hasPendingSignIn and marks delivered callbacks as external", async () => {
    const token = directSessionSignInHookToken("sess-1", "a1b2c3d4e5f6a1b2c3d4e5f6");
    const hasPendingSignIn = vi.fn(async () => true);
    const deliverAuthorizationCallback = vi.fn(async () => {});
    const response = await handleRuntimeOAuthCallback(
      new Request("https://app.example/callback?code=abc&state=st-1"),
      { attemptId: "attempt-1", name: "crm", token },
      { deliverAuthorizationCallback, hasPendingSignIn },
    );

    expect(response.status).toBe(200);
    expect(hasPendingSignIn).toHaveBeenCalledWith("sess-1", "crm", "attempt-1", token);
    expect(deliverAuthorizationCallback).toHaveBeenCalledWith(
      "sess-1",
      {
        attemptId: "attempt-1",
        callback: { method: "GET", params: { code: "abc", state: "st-1" } },
        connectionName: "crm",
        source: "external",
      },
      undefined,
    );
  });

  it("returns 404 when hasPendingSignIn rejects a mismatched secret token", async () => {
    const token = directSessionSignInHookToken("sess-1", "wrong-secret-0123456789");
    const hasPendingSignIn = vi.fn(async () => false);
    const deliverAuthorizationCallback = vi.fn(async () => {});
    const response = await handleRuntimeOAuthCallback(
      new Request("https://app.example/callback?error=access_denied"),
      { attemptId: "attempt-1", name: "crm", token },
      { deliverAuthorizationCallback, hasPendingSignIn },
    );

    expect(response.status).toBe(404);
    expect(hasPendingSignIn).toHaveBeenCalledWith("sess-1", "crm", "attempt-1", token);
    expect(deliverAuthorizationCallback).not.toHaveBeenCalled();
  });
});
