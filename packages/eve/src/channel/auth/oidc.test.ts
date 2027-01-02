import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { afterEach, describe, expect, it, vi } from "vitest";

import { authenticateOidcStrategy } from "#channel/auth/oidc.js";
import type { ResolvedOidcAuthStrategy } from "#channel/auth/types.js";

async function makeSignedToken(issuer: string, audience = "eve-api") {
  const { privateKey, publicKey } = await generateKeyPair("RS256");
  const publicJwk = await exportJWK(publicKey);
  const kid = `kid-${crypto.randomUUID()}`;
  const token = await new SignJWT({})
    .setProtectedHeader({ alg: "RS256", kid })
    .setIssuer(issuer)
    .setAudience(audience)
    .setSubject("svc:worker")
    .setIssuedAt()
    .setExpirationTime("5m")
    .sign(privateKey);
  return { jwks: { keys: [{ ...publicJwk, kid, use: "sig" }] }, token };
}

function makeStrategy(issuer: string, discoveryUrl: string): ResolvedOidcAuthStrategy {
  return {
    acceptCurrentVercelProject: false,
    audiences: ["eve-api"],
    clockSkewSeconds: 5,
    discoveryUrl,
    issuer,
    kind: "oidc",
  };
}

describe("authenticateOidcStrategy discovery validation", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("fetches discovery with redirect: error and an AbortSignal timeout", async () => {
    const id = crypto.randomUUID();
    const issuer = `https://issuer-${id}.example`;
    const discoveryUrl = `${issuer}/.well-known/openid-configuration`;
    const jwksUrl = `${issuer}/.well-known/jwks.json`;
    const { jwks, token } = await makeSignedToken(issuer);

    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url === discoveryUrl) {
        return new Response(JSON.stringify({ issuer, jwks_uri: jwksUrl }), {
          headers: { "content-type": "application/json" },
          status: 200,
        });
      }
      if (url === jwksUrl) {
        return new Response(JSON.stringify(jwks), {
          headers: { "content-type": "application/json" },
          status: 200,
        });
      }
      return new Response("not found", { status: 404 });
    });

    const result = await authenticateOidcStrategy({
      strategy: makeStrategy(issuer, discoveryUrl),
      token,
    });

    expect(result.kind).toBe("authenticated");
    const discoveryCall = fetchSpy.mock.calls.find(([input]) => input === discoveryUrl);
    expect(discoveryCall?.[1]).toMatchObject({
      headers: { accept: "application/json" },
      redirect: "error",
    });
    expect(discoveryCall?.[1]?.signal).toBeInstanceOf(AbortSignal);
    const jwksCall = fetchSpy.mock.calls.find(([input]) => input === jwksUrl);
    expect(jwksCall?.[1]).toMatchObject({
      redirect: "error",
    });
  });

  it.each([
    ["plain http jwks_uri for https issuer", "http://issuer.example/.well-known/jwks.json"],
    ["file scheme jwks_uri", "file:///etc/passwd"],
    ["jwks_uri with credentials", "https://user:pass@issuer.example/.well-known/jwks.json"],
    ["metadata link-local jwks_uri", "https://169.254.169.254/latest/meta-data/"],
    ["loopback https jwks_uri for public issuer", "https://127.0.0.1/.well-known/jwks.json"],
    ["RFC1918 private jwks_uri", "https://10.0.0.1/.well-known/jwks.json"],
  ])("rejects %s", async (_label, badJwksUri) => {
    const id = crypto.randomUUID();
    const issuer = `https://issuer-${id}.example`;
    const discoveryUrl = `${issuer}/.well-known/openid-configuration`;
    const { token } = await makeSignedToken(issuer);

    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify({ issuer, jwks_uri: badJwksUri }), {
        headers: { "content-type": "application/json" },
        status: 200,
      }),
    );

    const result = await authenticateOidcStrategy({
      strategy: makeStrategy(issuer, discoveryUrl),
      token,
    });

    expect(result).toMatchObject({
      kind: "misconfigured",
      message: expect.stringContaining("Discovery jwks_uri"),
    });
  });

  it("allows loopback http jwks_uri only when issuer is loopback http and rejects non-loopback http", async () => {
    const id = crypto.randomUUID();
    const issuer = `http://127.0.0.1:4123/${id}`;
    const discoveryUrl = `${issuer}/.well-known/openid-configuration`;
    const loopbackJwksUrl = `${issuer}/.well-known/jwks.json`;
    const { jwks, token } = await makeSignedToken(issuer);

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url === discoveryUrl) {
        return new Response(JSON.stringify({ issuer, jwks_uri: loopbackJwksUrl }), {
          headers: { "content-type": "application/json" },
          status: 200,
        });
      }
      if (url === loopbackJwksUrl) {
        return new Response(JSON.stringify(jwks), {
          headers: { "content-type": "application/json" },
          status: 200,
        });
      }
      return new Response("not found", { status: 404 });
    });

    const okResult = await authenticateOidcStrategy({
      strategy: makeStrategy(issuer, discoveryUrl),
      token,
    });
    expect(okResult.kind).toBe("authenticated");

    const badId = crypto.randomUUID();
    const badIssuer = `http://127.0.0.1:4123/${badId}`;
    const badDiscoveryUrl = `${badIssuer}/.well-known/openid-configuration`;
    const { token: badToken } = await makeSignedToken(badIssuer);

    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(
        JSON.stringify({ issuer: badIssuer, jwks_uri: "http://remote.example/jwks.json" }),
        { headers: { "content-type": "application/json" }, status: 200 },
      ),
    );

    const rejected = await authenticateOidcStrategy({
      strategy: makeStrategy(badIssuer, badDiscoveryUrl),
      token: badToken,
    });
    expect(rejected).toMatchObject({
      kind: "misconfigured",
      message: expect.stringContaining("Discovery jwks_uri must use https:"),
    });
  });

  it("rejects discovery documents whose issuer does not match the configured strategy issuer", async () => {
    const id = crypto.randomUUID();
    const issuer = `https://issuer-${id}.example`;
    const discoveryUrl = `${issuer}/.well-known/openid-configuration`;
    const { token } = await makeSignedToken(issuer);

    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(
        JSON.stringify({
          issuer: "https://other-issuer.example",
          jwks_uri: `${issuer}/.well-known/jwks.json`,
        }),
        { headers: { "content-type": "application/json" }, status: 200 },
      ),
    );

    const result = await authenticateOidcStrategy({
      strategy: makeStrategy(issuer, discoveryUrl),
      token,
    });

    expect(result).toMatchObject({
      kind: "misconfigured",
      message: expect.stringContaining("does not match expected issuer"),
    });
  });

  it("rejects discovery documents missing the required issuer field", async () => {
    const id = crypto.randomUUID();
    const issuer = `https://issuer-${id}.example`;
    const discoveryUrl = `${issuer}/.well-known/openid-configuration`;
    const { token } = await makeSignedToken(issuer);

    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify({ jwks_uri: `${issuer}/.well-known/jwks.json` }), {
        headers: { "content-type": "application/json" },
        status: 200,
      }),
    );

    const result = await authenticateOidcStrategy({
      strategy: makeStrategy(issuer, discoveryUrl),
      token,
    });

    expect(result).toMatchObject({
      kind: "misconfigured",
      message: expect.stringContaining("issuer"),
    });
  });

  it.each([
    [
      "metadata link-local discoveryUrl",
      "https://169.254.169.254/.well-known/openid-configuration",
    ],
    [
      "loopback discoveryUrl for public issuer",
      "https://127.0.0.1/.well-known/openid-configuration",
    ],
    ["RFC1918 private discoveryUrl", "https://10.0.0.1/.well-known/openid-configuration"],
  ])("rejects %s before issuing a network fetch", async (_label, badDiscoveryUrl) => {
    const id = crypto.randomUUID();
    const issuer = `https://issuer-${id}.example`;
    const { token } = await makeSignedToken(issuer);
    const fetchSpy = vi.spyOn(globalThis, "fetch");

    const result = await authenticateOidcStrategy({
      strategy: makeStrategy(issuer, badDiscoveryUrl),
      token,
    });

    expect(result).toMatchObject({
      kind: "misconfigured",
      message: expect.stringContaining("Discovery URL must not target a private or reserved host"),
    });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("rejects oversized discovery documents exceeding 64 KiB", async () => {
    const id = crypto.randomUUID();
    const issuer = `https://issuer-${id}.example`;
    const discoveryUrl = `${issuer}/.well-known/openid-configuration`;
    const { token } = await makeSignedToken(issuer);
    const oversized = JSON.stringify({
      issuer,
      jwks_uri: `${issuer}/.well-known/jwks.json`,
      padding: "x".repeat(70 * 1024),
    });

    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(oversized, {
        headers: { "content-type": "application/json" },
        status: 200,
      }),
    );

    const result = await authenticateOidcStrategy({
      strategy: makeStrategy(issuer, discoveryUrl),
      token,
    });

    expect(result).toMatchObject({
      kind: "misconfigured",
      message: expect.stringContaining("exceeds maximum size"),
    });
  });
});
