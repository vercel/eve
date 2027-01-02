import { beforeEach, describe, expect, it, vi } from "vitest";

const resumeHookMock = vi.hoisted(() => vi.fn());
const readLatestRunNamespaceValueMock = vi.hoisted(() => vi.fn());
const writeRunNamespaceValueMock = vi.hoisted(() => vi.fn());

vi.mock("@workflow/core/runtime", () => ({
  getHookByToken: async (token: string) => ({ runId: "owner", specVersion: 6, token }),
  getWorld: async () => ({ capabilities: { deploymentAffinity: true } }),
  resumeHook: (token: string, payload: unknown) => resumeHookMock(token, payload),
}));

vi.mock("#hosts/runtime/workflow-storage.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("#hosts/runtime/workflow-storage.js")>();
  return {
    ...actual,
    workflowStorage: {
      ...actual.workflowStorage,
      readLatestRunNamespaceValue: readLatestRunNamespaceValueMock,
      writeRunNamespaceValue: writeRunNamespaceValueMock,
    },
  };
});

import { directSessionSignInHookToken } from "#execution/callback-hook-tokens.js";
import { recordSignInCallbackSecret } from "#execution/connections/sign-in-secret.js";
import { createEveConnectionCallbackRoutePath } from "#protocol/routes.js";
import type { RouteContext } from "#definitions/authoring/channel.js";
import { handleConnectionCallbackRequest } from "#execution/connections/callback-route.js";
import { registerHost, registerInProcessRun } from "#execution/hosts.js";
import { sessionCommandHookToken, sessionInboxHookToken } from "#shared/session-inbox-address.js";

const SESSION_ID = "wrun_1";
const SECRET = "a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6";
const SIGN_IN_TOKEN = directSessionSignInHookToken(SESSION_ID, SECRET);
const INBOX = sessionInboxHookToken(sessionCommandHookToken(SESSION_ID));

function buildRouteContext(params: Readonly<Record<string, string>>): RouteContext {
  return {
    waitUntil: () => {},
    params,
    requestIp: null,
  };
}

function allowBinding(
  attemptId = "attempt-1",
  connectionName = "linear",
  sessionId = SESSION_ID,
  secret = SECRET,
): void {
  readLatestRunNamespaceValueMock.mockImplementation(async (runId: string, namespace: string) =>
    runId === sessionId && namespace === `eve.sign-in.${secret}`
      ? { active: true, attemptId, connectionName }
      : undefined,
  );
}

describe("handleConnectionCallbackRequest", () => {
  beforeEach(() => {
    resumeHookMock.mockReset();
    readLatestRunNamespaceValueMock.mockReset();
    writeRunNamespaceValueMock.mockReset();
    readLatestRunNamespaceValueMock.mockResolvedValue(undefined);
  });

  it("rejects requests with a missing connection name with 400", async () => {
    const response = await handleConnectionCallbackRequest(
      new Request("https://app.example.com/eve/v1/connections//callback/tok"),
      buildRouteContext({ token: "tok" }),
    );
    expect(response.status).toBe(400);
    expect(resumeHookMock).not.toHaveBeenCalled();
  });

  it("rejects requests with a missing token with 400", async () => {
    const response = await handleConnectionCallbackRequest(
      new Request("https://app.example.com/eve/v1/connections/linear/callback/"),
      buildRouteContext({ name: "linear" }),
    );
    expect(response.status).toBe(400);
    expect(resumeHookMock).not.toHaveBeenCalled();
  });

  it("rejects requests with a missing authorization attempt ID with 400", async () => {
    const response = await handleConnectionCallbackRequest(
      new Request("https://app.example.com/eve/v1/connections/linear/callback/tok"),
      buildRouteContext({ name: "linear", token: "tok" }),
    );
    expect(response.status).toBe(400);
    expect(resumeHookMock).not.toHaveBeenCalled();
  });

  it("forwards a verified GET callback into resumeHook as parsed params with no request headers", async () => {
    allowBinding();
    resumeHookMock.mockResolvedValueOnce(undefined);
    const url = `https://app.example.com${createEveConnectionCallbackRoutePath("linear", "attempt-1", SIGN_IN_TOKEN)}?code=abc&state=xyz`;
    const response = await handleConnectionCallbackRequest(
      new Request(url, {
        headers: { "x-probe": "1" },
        method: "GET",
      }),
      buildRouteContext({ attemptId: "attempt-1", name: "linear", token: SIGN_IN_TOKEN }),
    );

    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("text/html");
    const body = await response.text();
    expect(body).toContain("Sign-in response received");
    expect(body).not.toContain("Authorization complete");
    expect(body).toContain("Return to your app to check whether sign-in succeeded.");
    expect(body).toContain('aria-labelledby="authorization-title"');
    expect(body).toContain('class="icon" aria-hidden="true"');

    expect(resumeHookMock).toHaveBeenCalledTimes(1);
    const [token, payload] = resumeHookMock.mock.calls[0] ?? [];
    expect(token).toBe(INBOX);
    expect(payload).toEqual({
      kind: "authorization-callback",
      payloads: [
        {
          authorizationCallback: {
            attemptId: "attempt-1",
            connectionName: "linear",
            callback: {
              params: { code: "abc", state: "xyz" },
              method: "GET",
            },
            source: "external",
          },
        },
      ],
    });
  });

  it("captures form-encoded POST bodies before resuming the hook", async () => {
    allowBinding();
    resumeHookMock.mockResolvedValueOnce(undefined);
    const url = `https://app.example.com${createEveConnectionCallbackRoutePath("linear", "attempt-1", SIGN_IN_TOKEN)}`;
    await handleConnectionCallbackRequest(
      new Request(url, {
        body: "code=abc&state=xyz",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        method: "POST",
      }),
      buildRouteContext({ attemptId: "attempt-1", name: "linear", token: SIGN_IN_TOKEN }),
    );

    const [token, payload] = resumeHookMock.mock.calls[0] ?? [];
    expect(token).toBe(INBOX);
    expect(payload).toEqual({
      kind: "authorization-callback",
      payloads: [
        {
          authorizationCallback: {
            attemptId: "attempt-1",
            connectionName: "linear",
            callback: {
              params: { code: "abc", state: "xyz" },
              method: "POST",
              body: "code=abc&state=xyz",
            },
            source: "external",
          },
        },
      ],
    });
  });

  it("does not report success when the provider redirects back with an OAuth error", async () => {
    allowBinding();
    resumeHookMock.mockResolvedValueOnce(undefined);
    const url = `https://app.example.com${createEveConnectionCallbackRoutePath("linear", "attempt-1", SIGN_IN_TOKEN)}?error=access_denied&state=xyz`;
    const response = await handleConnectionCallbackRequest(
      new Request(url),
      buildRouteContext({ attemptId: "attempt-1", name: "linear", token: SIGN_IN_TOKEN }),
    );

    expect(resumeHookMock).toHaveBeenCalledTimes(1);
    expect(response.headers.get("content-type")).toContain("text/html");
    const body = await response.text();
    expect(body).not.toContain("Authorization complete");
    expect(body).toContain("Authorization not completed");
  });

  it("acknowledges a JSON POST callback without claiming sign-in succeeded", async () => {
    allowBinding();
    resumeHookMock.mockResolvedValueOnce(undefined);
    const jsonBody = JSON.stringify({ status: "error", error: { code: "invalid_grant" } });
    const response = await handleConnectionCallbackRequest(
      new Request(
        `https://app.example.com${createEveConnectionCallbackRoutePath("linear", "attempt-1", SIGN_IN_TOKEN)}`,
        {
          body: jsonBody,
          headers: { "content-type": "application/json" },
          method: "POST",
        },
      ),
      buildRouteContext({ attemptId: "attempt-1", name: "linear", token: SIGN_IN_TOKEN }),
    );
    expect(response.status).toBe(200);
    const html = await response.text();
    expect(html).toContain("Sign-in response received");
    expect(html).not.toContain("Authorization complete");
  });

  it("returns 404 when the workflow runtime reports no hook for the supplied token", async () => {
    allowBinding();
    resumeHookMock.mockRejectedValueOnce(new Error("hook not found"));
    const response = await handleConnectionCallbackRequest(
      new Request(
        `https://app.example.com${createEveConnectionCallbackRoutePath("linear", "attempt-1", SIGN_IN_TOKEN)}`,
      ),
      buildRouteContext({ attemptId: "attempt-1", name: "linear", token: SIGN_IN_TOKEN }),
    );
    expect(response.status).toBe(404);
    const body = await response.json();
    expect(body).toEqual(expect.objectContaining({ ok: false }));
  });

  it("delivers to a session a host runs in this process, without asking Workflow", async () => {
    const localSessionId = "http:local:session-1";
    const localSecret = "b1c2d3e4f5a6b1c2d3e4f5a6b1c2d3e4f5a6b1c2d3e4f5a6";
    const localToken = directSessionSignInHookToken(localSessionId, localSecret);
    const localInbox = sessionInboxHookToken(sessionCommandHookToken(localSessionId));
    const delivered: unknown[] = [];
    const unregisterRun = registerInProcessRun(localSessionId, () => ({
      attributes: {},
      createdAt: new Date(),
      runId: localSessionId,
      status: "running",
    }));
    const release = registerHost({
      deliver: async (token, sent) => {
        if (token !== localInbox) return undefined;
        delivered.push(sent);
        return "delivered";
      },
      runEnded: () => undefined,
      cancelRun: () => undefined,
    });
    try {
      await recordSignInCallbackSecret(localSessionId, localSecret, {
        attemptId: "attempt-1",
        connectionName: "linear",
      });
      const response = await handleConnectionCallbackRequest(
        new Request(
          `https://app.example.com${createEveConnectionCallbackRoutePath("linear", "attempt-1", localToken)}?code=abc`,
        ),
        buildRouteContext({ attemptId: "attempt-1", name: "linear", token: localToken }),
      );
      expect(response.status).toBe(200);
      const replayed = await handleConnectionCallbackRequest(
        new Request(
          `https://app.example.com${createEveConnectionCallbackRoutePath("linear", "attempt-1", localToken)}?code=abc`,
        ),
        buildRouteContext({ attemptId: "attempt-1", name: "linear", token: localToken }),
      );
      expect(replayed.status).toBe(404);
    } finally {
      release();
      unregisterRun();
    }
    expect(delivered).toEqual([
      {
        kind: "authorization-callback",
        payloads: [
          {
            authorizationCallback: {
              attemptId: "attempt-1",
              callback: { method: "GET", params: { code: "abc" } },
              connectionName: "linear",
              source: "external",
            },
          },
        ],
      },
    ]);
    expect(resumeHookMock).not.toHaveBeenCalled();
    expect(readLatestRunNamespaceValueMock).not.toHaveBeenCalled();
  });

  it("revokes a durable direct-session callback secret immediately after HTTP delivery so a rapid replay returns 404", async () => {
    const bindings = new Map<string, unknown>([
      [
        `${SESSION_ID}\0eve.sign-in.${SECRET}`,
        { active: true, attemptId: "attempt-1", connectionName: "linear" },
      ],
    ]);
    readLatestRunNamespaceValueMock.mockImplementation(async (runId: string, namespace: string) =>
      bindings.get(`${runId}\0${namespace}`),
    );
    writeRunNamespaceValueMock.mockImplementation(
      async (runId: string, namespace: string, value: unknown) => {
        bindings.set(`${runId}\0${namespace}`, value);
      },
    );
    resumeHookMock.mockResolvedValue(undefined);
    const url = `https://app.example.com${createEveConnectionCallbackRoutePath("linear", "attempt-1", SIGN_IN_TOKEN)}?code=abc&state=xyz`;
    const first = await handleConnectionCallbackRequest(
      new Request(url),
      buildRouteContext({ attemptId: "attempt-1", name: "linear", token: SIGN_IN_TOKEN }),
    );
    const second = await handleConnectionCallbackRequest(
      new Request(url),
      buildRouteContext({ attemptId: "attempt-1", name: "linear", token: SIGN_IN_TOKEN }),
    );
    expect(first.status).toBe(200);
    expect(second.status).toBe(404);
    expect(resumeHookMock).toHaveBeenCalledTimes(1);
  });

  it("answers not pending for a hosted session that ended, without asking Workflow", async () => {
    const endedSessionId = "local_ended_session";
    const endedSecret = "c1d2e3f4a5b6c1d2e3f4a5b6c1d2e3f4a5b6c1d2e3f4a5b6";
    const endedToken = directSessionSignInHookToken(endedSessionId, endedSecret);
    const endedInbox = sessionInboxHookToken(sessionCommandHookToken(endedSessionId));
    const unregisterRun = registerInProcessRun(endedSessionId, () => ({
      attributes: {},
      createdAt: new Date(),
      runId: endedSessionId,
      status: "completed",
    }));
    const release = registerHost({
      deliver: async (token) => (token === endedInbox ? "gone" : undefined),
      runEnded: () => undefined,
      cancelRun: () => undefined,
    });
    try {
      await recordSignInCallbackSecret(endedSessionId, endedSecret, {
        attemptId: "attempt-1",
        connectionName: "linear",
      });
      const response = await handleConnectionCallbackRequest(
        new Request(
          `https://app.example.com${createEveConnectionCallbackRoutePath("linear", "attempt-1", endedToken)}?code=abc`,
        ),
        buildRouteContext({ attemptId: "attempt-1", name: "linear", token: endedToken }),
      );
      expect(response.status).toBe(404);
    } finally {
      release();
      unregisterRun();
    }
    expect(resumeHookMock).not.toHaveBeenCalled();
  });

  it("delivers a callback to a workflow tool run's own sign-in hook", async () => {
    resumeHookMock.mockResolvedValueOnce(undefined);
    const token = "eve:sign-in:v1:0b1c2d3e";
    const response = await handleConnectionCallbackRequest(
      new Request(
        `https://app.example.com${createEveConnectionCallbackRoutePath("linear", "attempt-1", token)}?code=abc`,
      ),
      buildRouteContext({ attemptId: "attempt-1", name: "linear", token }),
    );
    expect(response.status).toBe(200);
    expect(resumeHookMock).toHaveBeenCalledExactlyOnceWith(
      token,
      expect.objectContaining({ kind: "authorization-callback" }),
    );
  });

  it.each([
    ["a deterministic session inbox hook token", INBOX],
    ["a hook authored code named", "order:1042"],
    ["a session inbox other than its stable one", "eve:inbox:v1:slack:C1:1700000000.000100"],
    ["a bare sign-in prefix", "eve:sign-in:v1:"],
    ["a direct session sign-in token without a secret", "eve:sign-in:v1:session:wrun_1"],
    [
      "a direct session sign-in token with a too-short secret",
      "eve:sign-in:v1:session:wrun_1:shortsecret",
    ],
    [
      "a direct session sign-in token with an unsafe secret",
      "eve:sign-in:v1:session:wrun_1:../bad",
    ],
  ])(
    "answers not pending for %s, without reading the request or resuming the hook",
    async (_, token) => {
      const delivered: unknown[] = [];
      const release = registerHost({
        deliver: async (_target, sent) => {
          delivered.push(sent);
          return "delivered";
        },
        runEnded: () => undefined,
        cancelRun: () => undefined,
      });
      try {
        const request = new Request(
          `https://app.example.com${createEveConnectionCallbackRoutePath("linear", "attempt-1", token)}`,
          { body: "code=abc", method: "POST" },
        );
        const response = await handleConnectionCallbackRequest(
          request,
          buildRouteContext({ attemptId: "attempt-1", name: "linear", token }),
        );
        expect(response.status).toBe(404);
        await expect(response.json()).resolves.toEqual({
          error: "Connection callback not pending.",
          ok: false,
        });
        expect(request.bodyUsed).toBe(false);
        expect(delivered).toEqual([]);
        expect(resumeHookMock).not.toHaveBeenCalled();
        expect(readLatestRunNamespaceValueMock).not.toHaveBeenCalled();
      } finally {
        release();
      }
    },
  );

  it.each([
    [
      "an unknown secret",
      {
        attemptId: "attempt-1",
        name: "linear",
        token: directSessionSignInHookToken(SESSION_ID, "deadbeefdeadbeefdeadbeefdeadbeef"),
      },
    ],
    [
      "a mismatched attemptId",
      { attemptId: "attempt-other", name: "linear", token: SIGN_IN_TOKEN },
    ],
    [
      "a mismatched connectionName",
      { attemptId: "attempt-1", name: "github", token: SIGN_IN_TOKEN },
    ],
  ])(
    "returns 404 for %s without reading the body or waking the session inbox",
    async (_, params) => {
      allowBinding();
      const request = new Request(
        `https://app.example.com${createEveConnectionCallbackRoutePath(params.name, params.attemptId, params.token)}`,
        { body: "code=abc", method: "POST" },
      );
      const response = await handleConnectionCallbackRequest(request, buildRouteContext(params));
      expect(response.status).toBe(404);
      expect(request.bodyUsed).toBe(false);
      expect(resumeHookMock).not.toHaveBeenCalled();
    },
  );

  it("rejects POST callback bodies exceeding 64 KiB with 413 without resuming the hook", async () => {
    allowBinding();
    const url = `https://app.example.com${createEveConnectionCallbackRoutePath("linear", "attempt-1", SIGN_IN_TOKEN)}`;
    const oversized = "a".repeat(65 * 1024);
    const response = await handleConnectionCallbackRequest(
      new Request(url, {
        body: oversized,
        headers: { "content-type": "application/x-www-form-urlencoded" },
        method: "POST",
      }),
      buildRouteContext({ attemptId: "attempt-1", name: "linear", token: SIGN_IN_TOKEN }),
    );
    expect(response.status).toBe(413);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(resumeHookMock).not.toHaveBeenCalled();
  });
});
