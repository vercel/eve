import { afterEach, describe, expect, expectTypeOf, it, vi } from "vitest";

import { Client } from "#client/client.js";
import { sendFollowedClientSession } from "#client/session.js";
import type { CreatedClientSession, CreatedIdleClientSession } from "#client/sessions.js";
import type { SendTurnInput } from "#client/types.js";
import {
  EVE_MESSAGE_STREAM_VERSION,
  EVE_STREAM_TAIL_INDEX_HEADER,
  EVE_STREAM_VERSION_HEADER,
} from "#protocol/session-http.js";
import type { SessionEvent } from "#protocol/session-event.js";
import { encodeTestLine } from "#testing/events.js";
import { encodeLine } from "#protocol/session-events/envelope.js";

afterEach(() => {
  vi.restoreAllMocks();
});

describe("Client.sessions", () => {
  it("carries the refreshed inbox handle across sends, snapshots, and restored session state", async () => {
    const hints: Array<string | null> = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (_request, init) => {
      hints.push(JSON.parse(String(init?.body)).inbox ?? null);
      expect(new Headers(init?.headers).has("x-eve-inbox")).toBe(false);
      return Response.json({
        sessionId: "session_1",
        deliveryId: `delivery_${hints.length}`,
        inbox: `handle_${hints.length}`,
      });
    });
    const client = new Client({ baseUrl: "https://eve.test" });
    const session = client.sessions.attach("session_1");
    await session.send("Alice starts the conversation.");
    await session.send("Bob follows up.");
    const restored = client.sessions.attach(session.state.sessionId, session.state);
    await restored.send("Alice continues after reopening it.");
    expect(hints).toEqual([null, "handle_1", "handle_2"]);
    expect(restored.state.inbox).toBe("handle_3");
  });

  it("returns the full session state, including inbox, from snapshot()", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(
      async () =>
        new Response(encodeTestLine({ type: "session.started", data: {} }), {
          headers: {
            [EVE_STREAM_VERSION_HEADER]: EVE_MESSAGE_STREAM_VERSION,
            [EVE_STREAM_TAIL_INDEX_HEADER]: "0",
          },
        }),
    );
    const client = new Client({ baseUrl: "https://eve.test" });
    const session = client.sessions.attach("session_1", { inbox: "handle_1" });

    const snapshot = await session.snapshot();

    expect(snapshot.session).toEqual({
      sessionId: "session_1",
      streamIndex: 1,
      inbox: "handle_1",
    });
    expect(session.state.streamIndex).toBe(0);
  });

  it("creates a session without starting a turn or opening its stream", async () => {
    const requests: Array<{ readonly body?: string; readonly url: string }> = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (request, init) => {
      requests.push({ body: init?.body as string | undefined, url: String(request) });
      return Response.json(
        { ok: true, sessionId: "wrun_prewarmer", status: "accepted" },
        { status: 202 },
      );
    });
    const client = new Client({ baseUrl: "https://eve.test" });

    const created = await client.sessions.create();
    expectTypeOf(created).toEqualTypeOf<CreatedIdleClientSession>();
    expect(Object.keys(created)).toEqual(["session"]);
    const { session } = created;

    expect(requests).toHaveLength(1);
    expect(new URL(requests[0]!.url).pathname).toBe("/eve/v1/session");
    expect(requests[0]!.body).toBeUndefined();
    expect(session.state).toEqual({ sessionId: "wrun_prewarmer", streamIndex: 0 });
  });

  it("returns structured output when fetch instrumentation clones the live stream", async () => {
    const scope = { runId: "run_0", turnId: "turn_0" };
    const events: SessionEvent[] = [
      { type: "session.started", data: {} },
      { type: "delivery.admitted", data: { deliveryId: "delivery_0" } },
      {
        data: { cause: { deliveryId: "delivery_0" }, follows: null, turnId: "turn_0" },
        scope: { turnId: "turn_0" },
        type: "turn.started",
      },
      {
        type: "delivery.consumed",
        data: { deliveryId: "delivery_0", turnId: "turn_0", parts: [] },
      },
      { data: { owner: { turnId: "turn_0" }, runId: "run_0" }, scope, type: "model.requested" },
      {
        data: {
          kind: "result",
          partId: "part_0",
          phase: "reply",
          runId: "run_0",
          value: { answer: "child-result" },
        },
        scope,
        type: "content.completed",
      },
      { data: { outcome: "completed", runId: "run_0" }, scope, type: "model.settled" },
      {
        data: { outcome: "completed", reply: ["part_0"], turnId: "turn_0" },
        scope: { turnId: "turn_0" },
        type: "turn.settled",
      },
      {
        type: "delivery.settled",
        data: { deliveryId: "delivery_0", turnId: "turn_0", outcome: "handled" },
      },
    ];
    let source: ReadableStreamDefaultController<Uint8Array> | undefined;
    let streamSignal: AbortSignal | undefined;
    let traceBody: Promise<string> | undefined;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (_request, init) => {
      if (init?.method === "POST") {
        return Response.json(
          { sessionId: "child-session", deliveryId: "delivery_0" },
          { status: 202 },
        );
      }
      streamSignal = init?.signal ?? undefined;
      const response = new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            source = controller;
            controller.enqueue(new TextEncoder().encode(events.map(encodeTestLine).join("")));
            streamSignal?.addEventListener("abort", () => controller.error(streamSignal?.reason));
          },
        }),
        { headers: { [EVE_STREAM_VERSION_HEADER]: EVE_MESSAGE_STREAM_VERSION } },
      );
      traceBody = response
        .clone()
        .text()
        .catch(() => "");
      return response;
    });
    const client = new Client({ baseUrl: "https://eve.test" });
    const { delivery, session } = await client.sessions.create({
      message: "Return a structured answer.",
      outputSchema: { type: "object", properties: { answer: { type: "string" } } },
    });
    const settled = vi.fn();
    const result = delivery.result().then(settled);
    try {
      await vi.waitFor(() => expect(settled).toHaveBeenCalledOnce());
      expect(settled).toHaveBeenCalledWith(
        expect.objectContaining({ data: { answer: "child-result" }, status: "completed" }),
      );
      expect(streamSignal?.aborted).toBe(true);
      expect(session.state.streamIndex).toBe(events.length);
    } finally {
      source?.error(new DOMException("Test cleanup", "AbortError"));
      await Promise.all([result, traceBody]);
    }
  });

  it("creates explicitly, streams by ID, and keeps the fixed session state", async () => {
    const requests: Array<{ readonly body?: string; readonly url: string }> = [];
    vi.spyOn(globalThis, "fetch")
      .mockImplementationOnce(async (request, init) => {
        requests.push({ body: init?.body as string | undefined, url: String(request) });
        return Response.json(
          { ok: true, sessionId: "wrun_A", deliveryId: "delivery_0" },
          { status: 202 },
        );
      })
      .mockImplementationOnce(async (request) => {
        requests.push({ url: String(request) });
        return new Response(
          encodeLine({
            at: "2026-10-20T00:00:00.000Z",
            facts: [
              { type: "delivery.admitted", data: { deliveryId: "delivery_0" } },
              { type: "delivery.settled", data: { deliveryId: "delivery_0", outcome: "ignored" } },
              { type: "session.ended", data: { outcome: "completed" } },
            ],
          }),
          { headers: { [EVE_STREAM_VERSION_HEADER]: EVE_MESSAGE_STREAM_VERSION } },
        );
      });
    const client = new Client({ baseUrl: "https://eve.test" });

    const input: SendTurnInput<{ answer: string }> = { message: "hello" };
    const created = await client.sessions.create(input);
    expectTypeOf(created).toEqualTypeOf<CreatedClientSession<{ answer: string }>>();
    const { delivery, session } = created;
    await delivery.result();

    expect(new URL(requests[0]!.url).pathname).toBe("/eve/v1/session");
    expect(JSON.parse(requests[0]!.body!)).toEqual({ message: "hello" });
    expect(new URL(requests[1]!.url).pathname).toBe("/eve/v1/session/wrun_A/stream");
    expect(session.state).toEqual({ sessionId: "wrun_A", streamIndex: 1 });
  });

  it("attaches without I/O and sends every operation through ID-only routes", async () => {
    const requests: Array<{ readonly body?: string; readonly url: string }> = [];
    const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async (request, init) => {
      const url = String(request);
      requests.push({ body: init?.body as string | undefined, url });
      return Response.json(
        { ok: true, sessionId: "wrun_A", deliveryId: `delivery_${requests.length}` },
        { status: 202 },
      );
    });
    const client = new Client({ baseUrl: "https://eve.test", credentials: "include" });

    const session = client.sessions.attach("wrun_A");
    expect(requests).toHaveLength(0);
    await session.send("follow-up");
    await session.cancel();
    await session.compact();
    await session.clear();
    await session.end({ reason: "fresh start" });

    expect(requests.map(({ url }) => new URL(url).pathname)).toEqual([
      "/eve/v1/session/wrun_A",
      "/eve/v1/session/wrun_A/stream",
      "/eve/v1/session/wrun_A/cancel",
      "/eve/v1/session/wrun_A/compact",
      "/eve/v1/session/wrun_A/clear",
      "/eve/v1/session/wrun_A/end",
    ]);
    expect(JSON.parse(requests[0]!.body!)).toEqual({ message: "follow-up" });
    expect(JSON.parse(requests[5]!.body!)).toEqual({ reason: "fresh start" });
    for (const [, init] of fetchMock.mock.calls) {
      expect(init?.credentials).toBe("include");
    }
    expect(session.state).toEqual({ sessionId: "wrun_A", streamIndex: 0 });
  });

  it("prepares the fixed session with a bodyless POST to its input route", async () => {
    const fetchMock = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(Response.json({ ok: true, status: "accepted" }, { status: 202 }));
    const session = new Client({
      baseUrl: "https://eve.test",
      credentials: "include",
    }).sessions.attach("session/1", { streamIndex: 4 });

    await expect(session.prewarm()).resolves.toEqual({ status: "accepted" });
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(fetchMock.mock.calls[0]?.[0]).toBe("https://eve.test/eve/v1/session/session%2F1");
    expect(fetchMock.mock.calls[0]?.[1]?.method).toBe("POST");
    expect(fetchMock.mock.calls[0]?.[1]?.body).toBeUndefined();
    expect(fetchMock.mock.calls[0]?.[1]?.credentials).toBe("include");
    expect(session.state).toEqual({ sessionId: "session/1", streamIndex: 4 });
  });

  it("sends only each control's own fields when options carry extra keys", async () => {
    const requests: Array<{ readonly body?: string; readonly signal?: AbortSignal | null }> = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (_request, init) => {
      requests.push({ body: init?.body as string | undefined, signal: init?.signal });
      return Response.json(
        { ok: true, sessionId: "wrun_A", deliveryId: `delivery_${requests.length}` },
        { status: 202 },
      );
    });
    const session = new Client({ baseUrl: "https://eve.test" }).sessions.attach("wrun_A");
    const signal = new AbortController().signal;
    const options = { signal, turnId: "turn_1", reason: "fresh start", extra: true };

    await session.cancel(options);
    await session.compact(options);
    await session.clear(options);
    await session.end(options);

    expect(requests.map(({ body }) => JSON.parse(body!))).toEqual([
      { turnId: "turn_1" },
      {},
      {},
      { reason: "fresh start" },
    ]);
    expect(requests.every((request) => request.signal === signal)).toBe(true);
  });

  it("does not cancel the locked response body after reading accepted turn JSON", async () => {
    const lockedCancels: string[] = [];
    const cancelRejections: unknown[] = [];
    const cancelPromises: Promise<unknown>[] = [];
    const originalCancel = ReadableStream.prototype.cancel;
    vi.spyOn(ReadableStream.prototype, "cancel").mockImplementation(function (
      this: ReadableStream,
      reason?: unknown,
    ) {
      if (this.locked) lockedCancels.push("locked");
      const result = originalCancel.call(this, reason);
      cancelPromises.push(
        result.catch((error: unknown) => {
          cancelRejections.push(error);
        }),
      );
      return result;
    });

    let deliveries = 0;
    const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async (_request, init) => {
      if ((init?.method ?? "GET") === "POST") {
        deliveries += 1;
        return Response.json(
          { ok: true, sessionId: "session_1", deliveryId: `delivery_${deliveries}` },
          { status: 202 },
        );
      }
      return Response.json({ error: "not ready", ok: false }, { status: 404 });
    });

    const client = new Client({ baseUrl: "https://eve.test", credentials: "include" });
    const { session } = await client.sessions.create({ message: "first" });
    await session.send("second");
    await session.respond([{ interactionId: "i_1", text: "Approved." }]);
    await sendFollowedClientSession(session, { message: "followed" });
    await Promise.allSettled(cancelPromises);

    expect(deliveries).toBe(4);
    for (const [, init] of fetchMock.mock.calls) {
      expect(init?.credentials).toBe("include");
    }
    expect(lockedCancels).toEqual([]);
    expect(cancelRejections).toEqual([]);
  });

  it("forwards operationId, idempotencyKey, and metadata on create and send", async () => {
    const bodies: Array<Record<string, unknown>> = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (_request, init) => {
      if ((init?.method ?? "GET") === "POST") {
        bodies.push(init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {});
        return Response.json(
          { ok: true, sessionId: "wrun_A", deliveryId: `delivery_${bodies.length}` },
          { status: 202 },
        );
      }
      return Response.json({ error: "not ready", ok: false }, { status: 404 });
    });
    const client = new Client({ baseUrl: "https://eve.test" });

    await client.sessions.create({ operationId: "op-empty" });
    const { session } = await client.sessions.create({
      idempotencyKey: "key-1",
      message: "first",
      metadata: { origin: "web" },
      operationId: "op-create",
    });
    await session.send("second", {
      idempotencyKey: "key-2",
      metadata: { step: 2 },
    });

    expect(bodies).toEqual([
      { operationId: "op-empty" },
      {
        message: "first",
        metadata: { origin: "web" },
        operationId: "op-create",
      },
      { idempotencyKey: "key-2", message: "second", metadata: { step: 2 } },
    ]);
  });

  it("applies reconnect.headersTimeoutMs to eager GET streams opened during session.send", async () => {
    vi.useFakeTimers();
    try {
      let getAborted = false;
      vi.spyOn(globalThis, "fetch").mockImplementation(async (_request, init) => {
        if ((init?.method ?? "GET") === "POST") {
          return Response.json(
            { deliveryId: "d_eager", ok: true, sessionId: "session_eager" },
            { status: 202 },
          );
        }
        return await new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => {
            getAborted = true;
            reject(init.signal?.reason ?? new Error("aborted"));
          });
        });
      });

      const client = new Client({ baseUrl: "https://eve.test" });
      const session = client.sessions.attach("session_eager");
      const callerController = new AbortController();
      const delivery = await session.send("hello", {
        reconnect: { baseDelayMs: 1, headersTimeoutMs: 50, maxAttempts: 1, maxDelayMs: 1 },
        signal: callerController.signal,
      });

      const reading = (async () => {
        for await (const _event of delivery.stream()) {
        }
      })();
      const rejection = expect(reading).rejects.toThrow(
        "Timed out waiting for session stream response headers after 50ms.",
      );
      await vi.advanceTimersByTimeAsync(100);
      await rejection;
      expect(getAborted).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("follows the session stream when awaiting session.end().result()", async () => {
    const streamUrls: URL[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (request, init) => {
      const url =
        request instanceof URL
          ? request
          : new URL(typeof request === "string" ? request : request.url);
      if ((init?.method ?? "GET") === "POST") {
        return Response.json(
          { deliveryId: "d_end", ok: true, sessionId: "session_end" },
          { status: 202 },
        );
      }
      streamUrls.push(url);
      const events = [
        {
          type: "delivery.admitted",
          data: { deliveryId: "d_end", kind: "control", control: "end" },
        },
        {
          type: "delivery.settled",
          data: { deliveryId: "d_end", outcome: "handled" },
        },
        {
          type: "session.ended",
          data: { outcome: "completed" },
        },
      ] as const;
      return new Response(events.map(encodeTestLine).join(""), {
        headers: { [EVE_STREAM_VERSION_HEADER]: EVE_MESSAGE_STREAM_VERSION },
        status: 200,
      });
    });

    const session = new Client({ baseUrl: "https://eve.test" }).sessions.attach("session_end");
    const result = await (await session.end({ reason: "fresh start" })).result();

    expect(result).toMatchObject({
      deliveryId: "d_end",
      outcome: "handled",
      sessionId: "session_end",
      status: "completed",
    });
    expect(streamUrls).toHaveLength(1);
    expect(streamUrls[0]?.searchParams.get("follow")).toBeNull();
  });
});
