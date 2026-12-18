import { describe, expect, it } from "vitest";

import { SessionNotActiveError } from "#shared/session-not-active-error.js";
import { ClientError, createClientError } from "#client/client-error.js";
import * as clientErrors from "#client/errors.js";
import * as client from "#client/index.js";

describe("ClientError", () => {
  it("uses structured eve JSON error bodies as the public message", () => {
    const error = new ClientError(
      401,
      JSON.stringify({
        code: "eve_production_auth_not_configured",
        error: "Production auth is not configured.",
        ok: false,
      }),
    );

    expect(error.message).toBe("Production auth is not configured.");
    expect(error.code).toBe("eve_production_auth_not_configured");
    expect(error.status).toBe(401);
  });

  it("summarizes HTML responses without exposing the document", () => {
    const error = new ClientError(404, "<!doctype html><title>Not Found</title>", {
      "content-type": "text/html; charset=utf-8",
    });

    expect(error.message).toBe(
      "Server returned 404 with an HTML response. Check the eve route and development server configuration.",
    );
    expect(error.body).toBe("<!doctype html><title>Not Found</title>");
  });

  it("falls back to the raw body for non-JSON errors", () => {
    const error = new ClientError(500, "Internal Server Error");

    expect(error.message).toBe("Internal Server Error");
    expect(error.code).toBe("http_error");
  });

  it.each([
    ["session_not_active", false],
    ["session_not_ready", true],
  ] as const)("maps a 409 %s response to SessionNotActiveError", (code, retryable) => {
    const error = createClientError(409, JSON.stringify({ code, error: "x", ok: false }));

    expect(SessionNotActiveError.is(error)).toBe(true);
    expect(error.code).toBe(code);
    expect((error as SessionNotActiveError).retryable).toBe(retryable);
  });

  it("preserves normalized response headers", () => {
    const source = new Headers({ Location: "https://vercel.com/sso-api?url=https://eve.test" });
    const error = new ClientError(302, "Redirecting...", source);
    source.set("location", "https://example.com");

    expect(error.headers).toEqual({
      location: "https://vercel.com/sso-api?url=https://eve.test",
    });
  });

  it("re-exports the same client error constructors from eve/client/errors and eve/client", () => {
    expect(clientErrors.AgentInfoResponseError).toBe(client.AgentInfoResponseError);
    expect(clientErrors.ClientError).toBe(client.ClientError);
    expect(clientErrors.ClientSessionStrandedError).toBe(client.ClientSessionStrandedError);
    expect(clientErrors.EveError).toBe(client.EveError);
    expect(clientErrors.HealthResponseError).toBe(client.HealthResponseError);
    expect(clientErrors.SessionFailedError).toBe(client.SessionFailedError);
    expect(clientErrors.SessionNotActiveError).toBe(client.SessionNotActiveError);
    expect(clientErrors.TurnFailedError).toBe(client.TurnFailedError);
  });
});
