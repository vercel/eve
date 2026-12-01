import { describe, expect, it, vi } from "vitest";

import {
  declaredAuthChallenges,
  httpBasic,
  jwtHmac,
  none,
  oauthResource,
  verifyHttpBasic,
  withAuthChallenges,
} from "#channel/auth/definitions.js";

function basicHeader(credentials: string): string {
  return `Basic ${Buffer.from(credentials, "utf8").toString("base64")}`;
}

describe("auth policy metadata", () => {
  it("lists the challenges a policy's 401 advertises, deduped in walk order", () => {
    const basic = httpBasic({ password: "secret-password", username: "alice" });
    const bearer = jwtHmac({
      algorithm: "HS256",
      audiences: ["agent"],
      issuer: "https://issuer.example.com",
      secret: "s".repeat(32),
    });
    expect(declaredAuthChallenges([basic, bearer, bearer]).map((c) => c.scheme)).toEqual([
      "Basic",
      "Bearer",
    ]);
    expect(declaredAuthChallenges(withAuthChallenges(() => null, [{ scheme: "Bearer" }]))).toEqual([
      { scheme: "Bearer" },
    ]);
    expect(declaredAuthChallenges(() => null)).toEqual([]);
    expect(declaredAuthChallenges(none())).toEqual([]);
    expect(
      declaredAuthChallenges(
        oauthResource(() => null, { issuer: "https://issuer.example.com" }),
      ).map((c) => c.scheme),
    ).toEqual(["Bearer"]);
  });
});

describe("httpBasic with an empty configured credential", () => {
  it.each([
    {
      name: "an empty username",
      config: { username: "", password: "top-secret" },
      header: ":top-secret",
    },
    { name: "an empty password", config: { username: "ops", password: "" }, header: "ops:" },
    { name: "an empty username and password", config: { username: "", password: "" }, header: ":" },
    {
      name: "a whitespace password",
      config: { username: "ops", password: "  " },
      header: "ops:  ",
    },
  ])("rejects the matching credential with $name", ({ config, header }) => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const request = new Request("https://agent.example/eve/v1/session", {
        headers: { authorization: basicHeader(header) },
        method: "POST",
      });
      expect(verifyHttpBasic(basicHeader(header), config)).toEqual({ ok: false });
      expect(httpBasic(config)(request)).toBeNull();
    } finally {
      errorSpy.mockRestore();
    }
  });

  it("logs the misconfiguration once per authenticator", () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const authFn = httpBasic({ username: "ops", password: "" });
      const request = new Request("https://agent.example/eve/v1/session", {
        headers: { authorization: basicHeader("ops:") },
      });
      authFn(request);
      authFn(request);
      expect(errorSpy.mock.calls.map((args) => String(args[0]))).toEqual([
        "[eve:auth.http-basic] httpBasic is misconfigured: username and password must be non-empty. Every Basic credential is rejected until both are set.",
      ]);
    } finally {
      errorSpy.mockRestore();
    }
  });
});
