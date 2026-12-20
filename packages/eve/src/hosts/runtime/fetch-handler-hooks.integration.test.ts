import { describe, expect, it } from "vitest";
import { SUBAGENT_SESSION_MARKER } from "#embed/core-subagents.js";
import { EVE_STREAM_TAIL_INDEX_HEADER } from "#protocol/session-http.js";
import { defineHarness } from "#shared/harness-definition.js";
import { createScriptedModel } from "#testing/scripted-model.js";
import { createAgent, createFetchHandler } from "#public/experimental/agent/index.js";
import { memory } from "#public/experimental/agent/storage/index.js";

describe("createFetchHandler hooks and metadata passthrough", () => {
  it("supports custom Response from canAccessSession, onSessionCreated cleanup, beforeSend overrides, and HTTP metadata passthrough", async () => {
    const seenMetadata: unknown[] = [];
    const createdSessions: string[] = [];
    let failOnCreate = false;
    const runtime = createAgent(
      {
        harness: defineHarness({
          model(ctx, below) {
            seenMetadata.push(ctx.turn?.metadata);
            return below();
          },
        }),
        instructions: "Test agent.",
        model: createScriptedModel(["First reply.", "Second reply."]).model as never,
      },
      { storage: memory() },
    );
    const handler = createFetchHandler(runtime, {
      authorize: (req) => {
        const id = req.headers.get("x-user");
        return id ? { id } : null;
      },
      beforeSend: (input) => {
        if (input.message === "block-me") {
          return Response.json({ error: "blocked" }, { status: 422 });
        }
        return {
          metadata: { ...input.metadata, enriched: true },
        };
      },
      canAccessSession: (sessionId, caller) => {
        if (sessionId === "s-custom-404") {
          return Response.json({ error: "hidden" }, { status: 404 });
        }
        return caller.id === "alice";
      },
      onSessionCreated: (sessionId) => {
        if (failOnCreate) throw new Error("ownership registration failed");
        createdSessions.push(sessionId);
      },
    });
    try {
      const hiddenRes = await handler(
        new Request("http://localhost/eve/v1/session/s-custom-404", {
          body: JSON.stringify({ message: "hi" }),
          headers: { "content-type": "application/json", "x-user": "alice" },
          method: "POST",
        }),
      );
      expect(hiddenRes.status).toBe(404);

      const blockedRes = await handler(
        new Request("http://localhost/eve/v1/session/s-ok", {
          body: JSON.stringify({ message: "block-me" }),
          headers: { "content-type": "application/json", "x-user": "alice" },
          method: "POST",
        }),
      );
      expect(blockedRes.status).toBe(422);

      const createdRes = await handler(
        new Request("http://localhost/eve/v1/session", {
          body: JSON.stringify({
            message: "Hello",
            metadata: { requestId: "req-7" },
            sessionId: "s-created",
          }),
          headers: { "content-type": "application/json", "x-user": "alice" },
          method: "POST",
        }),
      );
      expect(createdRes.status).toBe(202);
      expect(createdSessions).toEqual(["s-created"]);
      await expect.poll(() => seenMetadata.length).toBeGreaterThanOrEqual(1);
      expect(seenMetadata[0]).toEqual({ enriched: true, requestId: "req-7" });

      failOnCreate = true;
      const retryRes = await handler(
        new Request("http://localhost/eve/v1/session", {
          body: JSON.stringify({
            deliveryId: "d-retry-existing",
            message: "Hello retry",
            sessionId: "s-created",
          }),
          headers: { "content-type": "application/json", "x-user": "alice" },
          method: "POST",
        }),
      );
      expect(retryRes.status).toBe(202);
      expect(createdSessions).toEqual(["s-created"]);

      await expect(
        handler(
          new Request("http://localhost/eve/v1/session", {
            body: JSON.stringify({ sessionId: "s-failed-create" }),
            headers: { "content-type": "application/json", "x-user": "alice" },
            method: "POST",
          }),
        ),
      ).rejects.toThrow("ownership registration failed");
    } finally {
      await runtime.close();
    }
  });

  it("applies transformChildEvent on direct child stream URLs, preserves tail header, does not stall on null filters, and emits position markers", async () => {
    const runtime = createAgent(
      {
        instructions: "Child agent.",
        model: createScriptedModel(["Child reply."]).model as never,
      },
      { storage: memory() },
    );
    const childSessionId = `root-s1${SUBAGENT_SESSION_MARKER}worker-1`;
    let seenCount = 0;
    const handler = createFetchHandler(runtime, {
      authorize: () => ({ id: "alice" }),
      canAccessSession: () => true,
      transformChildEvent: (line) => {
        seenCount += 1;
        return seenCount <= 2 ? null : line;
      },
    });
    try {
      const delivery = await runtime.session(childSessionId).send("Run child task.");
      await delivery.result();

      const res = await handler(
        new Request(
          `http://localhost/eve/v1/session/${encodeURIComponent(childSessionId)}/stream?follow=false`,
          { method: "GET" },
        ),
      );
      expect(res.status).toBe(200);
      expect(res.headers.get(EVE_STREAM_TAIL_INDEX_HEADER)).toBeTruthy();
      expect(seenCount).toBeGreaterThan(2);

      const text = await res.text();
      const lines = text
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as Record<string, unknown>);
      expect(
        lines.some(
          (line) => line.$eve === "position" && typeof line.next === "number" && line.next >= 2,
        ),
      ).toBe(true);
      expect(lines.at(-1)).toMatchObject({ $eve: "stream.ended" });
    } finally {
      await runtime.close();
    }
  });

  it("preserves original Request identity in canAccessSession during inline NDJSON POST streaming", async () => {
    const authByRequest = new WeakMap<Request, { readonly id: string }>();
    const seenRequests: Request[] = [];
    const runtime = createAgent(
      {
        instructions: "Test agent.",
        model: createScriptedModel(["Inline reply."]).model as never,
      },
      { storage: memory() },
    );
    const handler = createFetchHandler(runtime, {
      authorize: (req) => authByRequest.get(req) ?? null,
      canAccessSession: (_sessionId, _caller, req) => {
        seenRequests.push(req);
        return authByRequest.has(req);
      },
    });
    try {
      const req = new Request("http://localhost/eve/v1/session?startIndex=0", {
        body: JSON.stringify({ message: "hello" }),
        headers: {
          accept: "application/x-ndjson, application/json",
          "content-type": "application/json",
        },
        method: "POST",
      });
      authByRequest.set(req, { id: "alice" });

      const res = await handler(req);
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toContain("application/x-ndjson");
      expect(seenRequests.length).toBeGreaterThan(0);
      for (const seen of seenRequests) {
        expect(seen).toBe(req);
      }
      await res.text();
    } finally {
      await runtime.close();
    }
  });
});
