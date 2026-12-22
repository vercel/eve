import { describe, expect, it, vi } from "vitest";

import {
  declaredAuthChallenges,
  httpBasic,
  jwtHmac,
  none,
  oauthResource,
  verifyHttpBasic,
  withAuthChallenges,
  type HttpBasicCredentials,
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

describe("HTTP Basic with invalid configured credentials", () => {
  const unset: unknown = undefined;
  const nullValue: unknown = null;
  const numericValue: unknown = 123;

  it.each([
    {
      name: "an empty username",
      config: { username: "", password: "top-secret" },
      header: ":top-secret",
    },
    { name: "an empty password", config: { username: "ops", password: "" }, header: "ops:" },
    { name: "an empty username and password", config: { username: "", password: "" }, header: ":" },
    {
      name: "a whitespace username",
      config: { username: "  ", password: "top-secret" },
      header: "  :top-secret",
    },
    {
      name: "a whitespace password",
      config: { username: "ops", password: "  " },
      header: "ops:  ",
    },
    {
      name: "an undefined username",
      config: { username: unset as string, password: "top-secret" },
      header: "ops:top-secret",
    },
    {
      name: "an undefined password",
      config: { username: "ops", password: unset as string },
      header: "ops:top-secret",
    },
    {
      name: "a numeric password",
      config: { username: "ops", password: numericValue as string },
      header: "ops:123",
    },
    {
      name: "null credentials",
      config: nullValue as HttpBasicCredentials,
      header: "ops:top-secret",
    },
    {
      name: "undefined credentials",
      config: unset as HttpBasicCredentials,
      header: "ops:top-secret",
    },
  ])("fails closed with $name and logs once per authenticator", ({ config, header }) => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const authFn = httpBasic(config);
      const authorization = basicHeader(header);
      const request = new Request("https://agent.example/eve/v1/session", {
        headers: { authorization },
      });

      expect(verifyHttpBasic(authorization, config)).toEqual({ ok: false });
      expect(errorSpy).not.toHaveBeenCalled();
      expect(authFn(request)).toBeNull();
      expect(authFn(request)).toBeNull();
      expect(errorSpy.mock.calls).toEqual([
        [expect.stringContaining("[eve:auth.http-basic] httpBasic is misconfigured")],
      ]);
    } finally {
      errorSpy.mockRestore();
    }
  });
});

describe("HTTP Basic with a password function", () => {
  const request = (credentials: string) =>
    new Request("https://agent.example/eve/v1/session", {
      headers: { authorization: basicHeader(credentials) },
    });

  it("reads the password on each request", async () => {
    let password = "first";
    const authFn = httpBasic({ username: "ops", password: async () => password });

    expect(await authFn(request("ops:first"))).toMatchObject({ principalId: "ops" });
    password = "second";
    expect(await authFn(request("ops:first"))).toBeNull();
    expect(await authFn(request("ops:second"))).toMatchObject({ principalId: "ops" });
  });

  it.each([
    {
      name: "throws",
      password: () => {
        throw new Error("CALLER_TOKEN=leaked-value is not set");
      },
    },
    {
      name: "rejects",
      password: () => Promise.reject(new Error("CALLER_TOKEN=leaked-value is not set")),
    },
    { name: "returns an empty value", password: () => "" },
    { name: "returns whitespace", password: async () => "  " },
  ])("fails closed when it $name and logs once without the detail", async ({ password }) => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const authFn = httpBasic({ username: "ops", password });

      expect(await authFn(request("ops:"))).toBeNull();
      expect(await authFn(request("ops:leaked-value"))).toBeNull();
      expect(errorSpy.mock.calls).toEqual([
        [expect.stringContaining("[eve:auth.http-basic] httpBasic is misconfigured")],
      ]);
      expect(JSON.stringify(errorSpy.mock.calls)).not.toContain("leaked-value");
    } finally {
      errorSpy.mockRestore();
    }
  });
});
