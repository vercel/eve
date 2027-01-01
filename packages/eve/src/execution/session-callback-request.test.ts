import http from "node:http";
import https from "node:https";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { requestPublicDestination } from "#execution/public-destination.js";
import { postSessionCallbackRequest } from "#execution/session-callback-request.js";

const actualPublicDestination = vi.hoisted(() => ({
  requestPublicDestination: undefined as typeof requestPublicDestination | undefined,
}));

vi.mock("#execution/public-destination.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("#execution/public-destination.js")>();
  actualPublicDestination.requestPublicDestination = actual.requestPublicDestination;
  return {
    ...actual,
    requestPublicDestination: vi.fn(),
  };
});

const requestPublicDestinationMock = vi.mocked(requestPublicDestination);

const callbackUrl = "https://agent.example.com/eve/v1/activity/opaque-token";
const requestContextSymbol = Symbol.for("@vercel/request-context");
const requestContextGlobal = globalThis as typeof globalThis & { [key: symbol]: unknown };

describe("postSessionCallbackRequest", () => {
  let errorSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.stubEnv("EVE_LOG_LEVEL", "error");
    errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    requestPublicDestinationMock.mockReset();
  });

  afterEach(() => {
    delete requestContextGlobal[requestContextSymbol];
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it.each(["session.completed", "turn.completed", "turn.failed"])(
    "logs %s HTTP failures with correlation fields and a redacted destination",
    async (kind) => {
      const response = new Response("private response body", { status: 404 });
      requestPublicDestinationMock.mockResolvedValue(response);

      const delivered = await postSessionCallbackRequest({
        body: {
          kind,
          callId: "call-1",
          sessionId: "child-session",
          subagentName: "research",
          message: "private update",
          output: "private result",
          error: "private failure",
          token: "private-body-token",
        },
        url: "https://user:password@agent.example.com/eve/v1/eve/v1/callback/private-token?secret=query#fragment",
      });

      expect(delivered.status).toBe(404);

      expect(errorSpy).toHaveBeenCalledExactlyOnceWith(
        "[eve:execution.session-callback] callback delivery failed",
        expect.objectContaining({
          kind,
          callId: "call-1",
          sessionId: "child-session",
          subagentName: "research",
          callbackOrigin: "https://agent.example.com",
          callbackPath: "/eve/v1/eve/v1/callback/[redacted]",
          failure: "http",
          statusCode: 404,
        }),
      );
      const logged = JSON.stringify(errorSpy.mock.calls);
      for (const secret of ["private", "password", "user:", "secret=query", "fragment"]) {
        expect(logged).not.toContain(secret);
      }
    },
  );

  it.each(["transport", "timeout"])(
    "logs %s failures without exposing the original error and preserves retry semantics",
    async (failure) => {
      const error = new Error(`request to ${callbackUrl} failed`, {
        cause: { authorization: "secret-credential" },
      });
      if (failure === "timeout") {
        vi.spyOn(AbortSignal, "timeout").mockReturnValue(AbortSignal.abort());
      }
      requestPublicDestinationMock.mockRejectedValue(error);

      await expect(
        postSessionCallbackRequest({
          body: { kind: "session.completed" },
          url: callbackUrl,
          timeoutMs: 123,
        }),
      ).rejects.toBe(error);

      expect(errorSpy).toHaveBeenCalledExactlyOnceWith(
        "[eve:execution.session-callback] callback delivery failed",
        expect.objectContaining({ failure, timeoutMs: 123 }),
      );
      expect(JSON.stringify(errorSpy.mock.calls)).not.toContain("opaque-token");
      expect(JSON.stringify(errorSpy.mock.calls)).not.toContain("secret-credential");
    },
  );

  it("uses the request OIDC token for a callback to the current Vercel deployment", async () => {
    vi.stubEnv("VERCEL", "1");
    vi.stubEnv("VERCEL_PROJECT_PRODUCTION_URL", "agent.example.com");
    requestContextGlobal[requestContextSymbol] = {
      get: () => ({ headers: { "x-vercel-oidc-token": " trusted-token " } }),
    };
    const requestMock = stubPublicRequest();

    await postSessionCallbackRequest({ body: { ok: true }, url: callbackUrl });

    expect(errorSpy).not.toHaveBeenCalled();

    expect(requestMock).toHaveBeenCalledWith(
      new URL(callbackUrl),
      expect.any(Object),
      expect.objectContaining({
        headers: {
          "content-type": "application/json",
          "x-vercel-trusted-oidc-idp-token": "trusted-token",
        },
      }),
    );
  });

  it.each([
    ["https://parent.example.com", true],
    ["https://parent.example.com:8443", false],
    ["https://other.example.com", false],
    ["https://parent-abc123-team.preview.example.com", true],
    ["https://preview.example.com", false],
    ["https://a.parent-abc123-team.preview.example.com", false],
    ["https://parent-abc123-team.preview.example.com:8443", false],
    ["https://parent-abc123-team.evilpreview.example.com", false],
    ["https://parent-abc123-team.preview.example.com.", false],
    ["https://parent.example.org", true],
  ] as const)(
    "scopes configured callback credentials to trusted origin %s",
    async (origin, attached) => {
      vi.stubEnv("VERCEL", "1");
      vi.stubEnv("VERCEL_URL", "child.example.com");
      vi.stubEnv("VERCEL_OIDC_TOKEN", "test-only-child-oidc");
      vi.stubEnv(
        "EVE_CALLBACK_TRUSTED_ORIGINS",
        "https://parent.example.com, https://*.preview.example.com, https://*.example.org",
      );
      const requestMock = stubPublicRequest();

      await postSessionCallbackRequest({
        body: { ok: true },
        url: `${origin}/eve/v1/callback/token`,
      });

      expect(
        new Headers(requestMock.mock.calls[0]?.[2]?.headers).get("x-vercel-trusted-oidc-idp-token"),
      ).toBe(attached ? "test-only-child-oidc" : null);
    },
  );

  it.each([
    "https://parent.example.com/path",
    "https://*.com",
    "https://*.vercel.app",
    "https://*.vercel.app.",
    "https://*.preview.example.com.",
    "https://parent*.example.com",
    "https://*.*.example.com",
  ])("rejects invalid trusted-origin configuration %s before fetching", async (entry) => {
    vi.stubEnv("VERCEL", "1");
    vi.stubEnv("VERCEL_URL", "child.example.com");
    vi.stubEnv("VERCEL_PROJECT_PRODUCTION_URL", "child.example.com");
    vi.stubEnv("EVE_CALLBACK_TRUSTED_ORIGINS", entry);
    const requestMock = stubPublicRequest();

    await expect(postSessionCallbackRequest({ body: {}, url: callbackUrl })).rejects.toThrow(
      "EVE_CALLBACK_TRUSTED_ORIGINS",
    );
    expect(requestMock).not.toHaveBeenCalled();
    expect(errorSpy).not.toHaveBeenCalled();
  });

  it("keeps same-deployment callbacks independent of external-origin configuration", async () => {
    vi.stubEnv("VERCEL", "1");
    vi.stubEnv("VERCEL_URL", "agent.example.com");
    vi.stubEnv("VERCEL_OIDC_TOKEN", "test-only-oidc");
    vi.stubEnv("EVE_CALLBACK_TRUSTED_ORIGINS", "invalid-config,");
    const requestMock = stubPublicRequest();

    await postSessionCallbackRequest({ body: {}, url: callbackUrl });

    expect(
      new Headers(requestMock.mock.calls[0]?.[2]?.headers).get("x-vercel-trusted-oidc-idp-token"),
    ).toBe("test-only-oidc");
  });

  it("falls back to the deployment OIDC environment variable", async () => {
    vi.stubEnv("VERCEL", "1");
    vi.stubEnv("VERCEL_URL", "agent.example.com");
    vi.stubEnv("VERCEL_OIDC_TOKEN", "environment-token");
    const requestMock = stubPublicRequest();

    await postSessionCallbackRequest({ body: { ok: true }, url: callbackUrl });

    expect(
      new Headers(requestMock.mock.calls[0]?.[2]?.headers).get("x-vercel-trusted-oidc-idp-token"),
    ).toBe("environment-token");
  });

  it.each([
    ["a non-Vercel runtime", {}, callbackUrl],
    [
      "an external callback",
      { VERCEL: "1", VERCEL_PROJECT_PRODUCTION_URL: "agent.example.com" },
      "https://external.example.com/eve/v1/callback/token",
    ],
    [
      "a non-HTTPS callback",
      { VERCEL: "1", VERCEL_ENV: "development", VERCEL_URL: "localhost:3000" },
      "http://localhost:3000/eve/v1/activity/token",
    ],
  ])("does not attach ambient credentials for %s", async (_name, env, url) => {
    vi.stubEnv("VERCEL_OIDC_TOKEN", "ambient-token");
    for (const [key, value] of Object.entries(env)) vi.stubEnv(key, value);
    const requestMock = stubPublicRequest();

    await postSessionCallbackRequest({ body: { ok: true }, url });

    expect(
      new Headers(requestMock.mock.calls[0]?.[2]?.headers).has("x-vercel-trusted-oidc-idp-token"),
    ).toBe(false);
  });

  it.each([
    ["a loopback address", {}, "http://127.0.0.1:3000/eve/v1/callback/token"],
    ["an IPv6 loopback address", {}, "http://[::1]:3000/eve/v1/callback/token"],
    ["a localhost name", {}, "http://localhost:3000/eve/v1/callback/token"],
    ["a private address", { EVE_DEV: "1" }, "http://10.0.0.5/eve/v1/callback/token"],
    ["cloud metadata", { EVE_DEV: "1" }, "http://169.254.169.254/eve/v1/callback/token"],
    ["a non-HTTP scheme", { EVE_DEV: "1" }, "file:///eve/v1/callback/token"],
  ])("rejects %s before connecting without retries", async (_name, env, url) => {
    stubProductionServer();
    for (const [key, value] of Object.entries(env)) vi.stubEnv(key, value);
    const httpSpy = vi.spyOn(http, "request");
    const httpsSpy = vi.spyOn(https, "request");
    requestPublicDestinationMock.mockImplementation((...args) =>
      actualPublicDestination.requestPublicDestination!(...args),
    );

    await expect(postSessionCallbackRequest({ body: { ok: true }, url })).rejects.toMatchObject({
      message: expect.stringMatching(/must not target localhost, private|must use http or https/),
      name: "FatalError",
    });

    expect(httpSpy).not.toHaveBeenCalled();
    expect(httpsSpy).not.toHaveBeenCalled();
    expect(errorSpy).toHaveBeenCalledExactlyOnceWith(
      "[eve:execution.session-callback] callback delivery failed",
      expect.objectContaining({ failure: "blocked-destination" }),
    );
  });

  it("allows loopback callbacks on a local development server", async () => {
    vi.stubEnv("EVE_DEV", "1");
    const requestMock = stubPublicRequest();
    const url = "http://127.0.0.1:3000/eve/v1/callback/token";

    const delivered = await postSessionCallbackRequest({ body: { ok: true }, url });

    expect(delivered.status).toBe(202);

    expect(requestMock).toHaveBeenCalledWith(
      new URL(url),
      { allowLoopback: true },
      expect.objectContaining({ method: "POST" }),
    );
  });
});

function stubProductionServer(): void {
  vi.stubEnv("EVE_DEV", "");
  vi.stubEnv("VERCEL", "");
  vi.stubEnv("VERCEL_ENV", "");
}

function stubPublicRequest() {
  requestPublicDestinationMock.mockResolvedValue(new Response(null, { status: 202 }));
  return requestPublicDestinationMock;
}
