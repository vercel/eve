import { afterEach, describe, expect, it, vi } from "vitest";

import { Client } from "#client/client.js";
import {
  createEvalTargetHandle,
  createNoTargetHandle,
  resolveEvalTargetHandle,
  scopeEvalTargetHandle,
  targetTools,
} from "#evals/target.js";
import { createTestAgentInfoResult } from "#internal/testing/agent-info-fixture.js";

afterEach(() => {
  vi.restoreAllMocks();
});

describe("resolveEvalTargetHandle", () => {
  it("performs health/info handshake and exposes target capabilities", async () => {
    const fetches: Array<{ method: string; url: string }> = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (request, init) => {
      const url = fetchUrl(request);
      fetches.push({ method: init?.method ?? "GET", url });

      if (url.endsWith("/eve/v1/health")) {
        return Response.json({ ok: true, status: "ready", workflowId: "wf" });
      }

      if (url.endsWith("/eve/v1/info")) {
        return Response.json(infoPayload({ name: "agent-basic-runtime" }));
      }

      if (url.endsWith("/eve/v1/dev/schedules/heartbeat")) {
        return Response.json({ scheduleId: "heartbeat", sessionIds: ["session-1"] });
      }

      return Response.json({ error: "not found" }, { status: 404 });
    });

    const client = new Client({ baseUrl: "http://127.0.0.1:3000" });
    const target = await resolveEvalTargetHandle({
      client,
      expectedAgentName: "agent-basic-runtime",
      kind: "local",
      url: "http://127.0.0.1:3000",
    });

    expect(target.url).toBe("http://127.0.0.1:3000");
    expect(target.capabilities).toEqual({ devRoutes: true });
    expect(targetTools(target)).toEqual({ dynamic: false, static: [] });
    expect(
      targetTools(
        createEvalTargetHandle({
          capabilities: { devRoutes: true },
          client,
          kind: "local",
          url: target.url,
        }),
      ),
    ).toBeUndefined();
    const { dispatchSchedule } = target;
    await expect(dispatchSchedule("heartbeat")).resolves.toEqual({
      scheduleId: "heartbeat",
      sessionIds: ["session-1"],
    });
    expect(fetches.map((fetch) => `${fetch.method} ${new URL(fetch.url).pathname}`)).toEqual([
      "GET /eve/v1/health",
      "GET /eve/v1/info",
      "POST /eve/v1/dev/schedules/heartbeat",
    ]);
  });

  it("fails when the target identity does not match the current app", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(async (request) => {
      const url = fetchUrl(request);
      if (url.endsWith("/eve/v1/health")) {
        return Response.json({ ok: true, status: "ready", workflowId: "wf" });
      }
      return Response.json(infoPayload({ name: "other-agent" }));
    });

    await expect(
      resolveEvalTargetHandle({
        client: new Client({ baseUrl: "http://127.0.0.1:3000" }),
        expectedAgentName: "agent-basic-runtime",
        kind: "remote",
        url: "http://127.0.0.1:3000",
      }),
    ).rejects.toThrow(/agent-basic-runtime/);
  });

  it("accepts a scoped package target when the runtime reports the app basename", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(async (request) => {
      const url = fetchUrl(request);
      if (url.endsWith("/eve/v1/health")) {
        return Response.json({ ok: true, status: "ready", workflowId: "wf" });
      }
      return Response.json(infoPayload({ name: "agent" }));
    });

    await expect(
      resolveEvalTargetHandle({
        client: new Client({ baseUrl: "http://127.0.0.1:4275" }),
        expectedAgentName: "@acme/agent",
        kind: "remote",
        url: "http://127.0.0.1:4275",
      }),
    ).resolves.toMatchObject({
      kind: "remote",
      url: "http://127.0.0.1:4275",
    });
  });

  it("rejects a scoped package target when the unscoped runtime name differs", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(async (request) => {
      const url = fetchUrl(request);
      if (url.endsWith("/eve/v1/health")) {
        return Response.json({ ok: true, status: "ready", workflowId: "wf" });
      }
      return Response.json(infoPayload({ name: "other-agent" }));
    });

    await expect(
      resolveEvalTargetHandle({
        client: new Client({ baseUrl: "http://127.0.0.1:4275" }),
        expectedAgentName: "@acme/agent",
        kind: "remote",
        url: "http://127.0.0.1:4275",
      }),
    ).rejects.toThrow(/@acme\/agent/);
  });

  it("names the operator credential to use when the info route refuses the caller", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(async (request) => {
      const url = fetchUrl(request);
      if (url.endsWith("/eve/v1/health")) {
        return Response.json({ ok: true, status: "ready", workflowId: "wf" });
      }
      return Response.json(
        { code: "info_forbidden", error: "Forbidden.", ok: false },
        { status: 403 },
      );
    });

    await expect(
      resolveEvalTargetHandle({
        client: new Client({ baseUrl: "https://agent.example.com" }),
        kind: "remote",
        url: "https://agent.example.com",
      }),
    ).rejects.toThrow(
      /Eval target https:\/\/agent\.example\.com refused GET \/eve\/v1\/info.*principalType "service".*allowAgentInfo: true/,
    );
  });
});

function fetchUrl(request: string | URL | Request): string {
  if (typeof request === "string") return request;
  if (request instanceof URL) return request.href;
  return request.url;
}

function infoPayload(input: { readonly name: string }) {
  return createTestAgentInfoResult({ name: input.name });
}

describe("createNoTargetHandle", () => {
  it("has no url or dev routes and every method rejects", async () => {
    const target = createNoTargetHandle();

    expect(target).toMatchObject({ kind: "none", url: "", capabilities: { devRoutes: false } });
    expect(() => target.attach("session")).toThrow(/target\.attach\(\) is unavailable/);
    await expect(target.fetch("/x")).rejects.toThrow(/target\.fetch\(\) is unavailable/);
    await expect(target.dispatchSchedule("beat")).rejects.toThrow(
      /target\.dispatchSchedule\(\) is unavailable/,
    );
  });

  it("stays the same handle when scoped to an eval", () => {
    const target = createNoTargetHandle();
    expect(scopeEvalTargetHandle(target, {})).toBe(target);
  });
});
