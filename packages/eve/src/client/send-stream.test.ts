import { afterEach, describe, expect, it, vi } from "vitest";

import { ClientSession } from "#client/session.js";
import type { SessionEvent } from "#protocol/session-event.js";
import { LEASE_ENDED_RECORD } from "#protocol/session-events/envelope.js";
import {
  EVE_DELIVERY_ID_HEADER,
  EVE_MESSAGE_STREAM_CONTENT_TYPE,
  EVE_MESSAGE_STREAM_VERSION,
  EVE_SESSION_ID_HEADER,
  EVE_STREAM_VERSION_HEADER,
} from "#protocol/session-http.js";
import { encodeTestLine, testTurnFacts as turn } from "#testing/events.js";

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function session() {
  return new ClientSession(
    { baseUrl: "https://eve.test", resolveHeaders: async () => new Headers() },
    { sessionId: "session_1", streamIndex: 3 },
  );
}

function stream(events: readonly SessionEvent[], onCancel = () => {}) {
  const body = events.map(encodeTestLine).join("");
  return new Response(
    new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(body));
        controller.close();
      },
      cancel: onCancel,
    }),
    { headers: { [EVE_STREAM_VERSION_HEADER]: EVE_MESSAGE_STREAM_VERSION } },
  );
}

function routes(get: () => Response, post: () => Promise<Response> | Response) {
  const calls: string[] = [];
  vi.spyOn(globalThis, "fetch").mockImplementation(async (request, init) => {
    const url = new URL(String(request));
    calls.push(`${init?.method ?? "GET"} ${url.pathname}${url.search}`);
    return init?.method === "POST" ? await post() : get();
  });
  return calls;
}

const accepted = () =>
  Response.json({ sessionId: "session_1", deliveryId: "new-delivery" }, { status: 202 });

describe("a send's stream", () => {
  it("opens as the send goes out, and the delivery's first read uses it", async () => {
    const calls = routes(
      () => stream(turn(1, "REPORT", ["new-delivery"])),
      () => accepted(),
    );

    const delivery = await session().send("report");
    expect(calls).toEqual([
      "POST /eve/v1/session/session_1?startIndex=3",
      "GET /eve/v1/session/session_1/stream?startIndex=3",
    ]);
    expect((await delivery.result()).reply).toBe("REPORT");
    expect(calls).toHaveLength(2);
  });

  it("closes unread once the delivery has held it long enough", async () => {
    const cancelled = vi.fn();
    routes(
      () => stream([], cancelled),
      () => accepted(),
    );
    vi.useFakeTimers();

    await session().send("report");
    await vi.advanceTimersByTimeAsync(9_999);
    expect(cancelled).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(cancelled).toHaveBeenCalled();
  });

  it("closes when the send fails", async () => {
    const cancelled = vi.fn();
    routes(
      () => stream([], cancelled),
      () => Response.json({ error: "Failed.", ok: false }, { status: 500 }),
    );

    await expect(session().send("report")).rejects.toThrow();
    await vi.waitFor(() => expect(cancelled).toHaveBeenCalled());
  });

  it("aborts an open still waiting for its response when the send fails", async () => {
    const getStarted = Promise.withResolvers<AbortSignal | undefined>();
    vi.spyOn(globalThis, "fetch").mockImplementation(async (_request, init) => {
      if (init?.method === "POST") {
        await getStarted.promise;
        return Response.json({ error: "Failed.", ok: false }, { status: 500 });
      }
      getStarted.resolve(init?.signal ?? undefined);
      return await new Promise<Response>(() => {});
    });

    await expect(session().send("report")).rejects.toThrow();
    expect((await getStarted.promise)?.aborted).toBe(true);
  });

  it("is opened again by a read that finds it failed", async () => {
    let gets = 0;
    const calls = routes(
      () =>
        (gets += 1) === 1
          ? Response.json({ error: "Session not found.", ok: false }, { status: 404 })
          : stream(turn(1, "REPORT", ["new-delivery"])),
      () => accepted(),
    );

    const delivery = await session().send("report");
    expect((await delivery.result()).reply).toBe("REPORT");
    expect(calls.filter((call) => call.startsWith("GET"))).toHaveLength(2);
  });

  it("closes the connection of each retried attempt", async () => {
    const cancelled = vi.fn();
    let posts = 0;
    routes(
      () => stream([], cancelled),
      () =>
        (posts += 1) <= 2
          ? Response.json(
              { code: "session_not_ready", error: "Not ready.", ok: false },
              { status: 409 },
            )
          : accepted(),
    );
    vi.useFakeTimers();

    const sent = session().send("report");
    await vi.advanceTimersByTimeAsync(1_000);
    await sent;
    expect(cancelled).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(cancelled).toHaveBeenCalledTimes(3);
  });

  it("stops a read whose signal aborts while the connection opens", async () => {
    const opening = Promise.withResolvers<Response>();
    const cancelled = vi.fn();
    let getSignal: AbortSignal | undefined;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (_request, init) => {
      if (init?.method === "POST") return accepted();
      getSignal = init?.signal ?? undefined;
      return await opening.promise;
    });

    const delivery = await session().send("report");
    const controller = new AbortController();
    const reading = delivery.result({ signal: controller.signal });
    controller.abort();
    await expect(reading).rejects.toThrow();
    expect(getSignal?.aborted).toBe(true);
    opening.resolve(stream([], cancelled));
    await vi.waitFor(() => expect(cancelled).toHaveBeenCalled());
  });

  it("adopts inline NDJSON POST streams, skips speculative GET on later turns, and reconnects on lease-ended", async () => {
    const calls: string[] = [];
    const postTurn1 = turn(1, "FIRST", ["d-1"]);
    const postTurn2 = turn(2, "SECOND", ["d-2"]);
    let postIndex = 0;

    vi.spyOn(globalThis, "fetch").mockImplementation(async (request, init) => {
      const url = new URL(String(request));
      calls.push(`${init?.method ?? "GET"} ${url.pathname}${url.search}`);
      if (init?.method === "POST") {
        postIndex += 1;
        if (postIndex === 1) {
          const body = postTurn1.map(encodeTestLine).join("");
          return new Response(
            new ReadableStream<Uint8Array>({
              start(controller) {
                controller.enqueue(new TextEncoder().encode(body));
                controller.close();
              },
            }),
            {
              headers: {
                "content-type": EVE_MESSAGE_STREAM_CONTENT_TYPE,
                [EVE_DELIVERY_ID_HEADER]: "d-1",
                [EVE_SESSION_ID_HEADER]: "session_inline",
                [EVE_STREAM_VERSION_HEADER]: EVE_MESSAGE_STREAM_VERSION,
              },
              status: 200,
            },
          );
        }
        const half = `${encodeTestLine(postTurn2[0]!)}${JSON.stringify(LEASE_ENDED_RECORD)}\n`;
        return new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(new TextEncoder().encode(half));
              controller.close();
            },
          }),
          {
            headers: {
              "content-type": EVE_MESSAGE_STREAM_CONTENT_TYPE,
              [EVE_DELIVERY_ID_HEADER]: "d-2",
              [EVE_SESSION_ID_HEADER]: "session_inline",
              [EVE_STREAM_VERSION_HEADER]: EVE_MESSAGE_STREAM_VERSION,
            },
            status: 200,
          },
        );
      }
      return stream(postTurn2.slice(1));
    });

    const context = { baseUrl: "https://eve.test", resolveHeaders: async () => new Headers() };
    const created = await ClientSession.create(context, { message: "first" });
    expect((await created.delivery.result()).reply).toBe("FIRST");
    expect(calls).toEqual(["POST /eve/v1/session?startIndex=0"]);

    const second = await created.session.send("second");
    expect((await second.result()).reply).toBe("SECOND");
    expect(calls).toEqual([
      "POST /eve/v1/session?startIndex=0",
      `POST /eve/v1/session/session_inline?startIndex=${postTurn1.length}`,
      `GET /eve/v1/session/session_inline/stream?startIndex=${postTurn1.length + 1}`,
    ]);
  });

  it("cancels an unread inline NDJSON POST stream after the hold window", async () => {
    const cancelled = vi.fn();
    vi.spyOn(globalThis, "fetch").mockImplementation(
      async () =>
        new Response(
          new ReadableStream<Uint8Array>({
            cancel: cancelled,
            start() {},
          }),
          {
            headers: {
              "content-type": EVE_MESSAGE_STREAM_CONTENT_TYPE,
              [EVE_DELIVERY_ID_HEADER]: "d-unread",
              [EVE_SESSION_ID_HEADER]: "session_unread",
              [EVE_STREAM_VERSION_HEADER]: EVE_MESSAGE_STREAM_VERSION,
            },
            status: 200,
          },
        ),
    );
    vi.useFakeTimers();

    const context = { baseUrl: "https://eve.test", resolveHeaders: async () => new Headers() };
    await ClientSession.create(context, { message: "fire and forget" });
    await vi.advanceTimersByTimeAsync(9_999);
    expect(cancelled).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(cancelled).toHaveBeenCalled();
  });

  it("skips inline POST negotiation for negative streamIndex or submission signal, and preserves inbox on inline POST", async () => {
    const accepts: Array<string | null> = [];
    const postTurn1 = turn(1, "INLINE", ["d-inline"]);
    vi.spyOn(globalThis, "fetch").mockImplementation(async (_request, init) => {
      const headers = new Headers(init?.headers);
      if (init?.method === "POST") {
        accepts.push(headers.get("accept"));
        if ((headers.get("accept") ?? "").includes("application/x-ndjson")) {
          const body = postTurn1.map(encodeTestLine).join("");
          return new Response(
            new ReadableStream<Uint8Array>({
              start(controller) {
                controller.enqueue(new TextEncoder().encode(body));
                controller.close();
              },
            }),
            {
              headers: {
                "content-type": EVE_MESSAGE_STREAM_CONTENT_TYPE,
                [EVE_DELIVERY_ID_HEADER]: "d-inline",
                [EVE_SESSION_ID_HEADER]: "session_1",
                [EVE_STREAM_VERSION_HEADER]: EVE_MESSAGE_STREAM_VERSION,
              },
              status: 200,
            },
          );
        }
        return accepted();
      }
      return stream(turn(1, "FALLBACK", ["new-delivery"]));
    });

    const negSession = new ClientSession(
      { baseUrl: "https://eve.test", resolveHeaders: async () => new Headers() },
      { sessionId: "session_1", streamIndex: -1 },
    );
    await negSession.send("neg");
    expect(accepts.at(-1)).toBeNull();

    const sigController = new AbortController();
    await session().send("with-signal", { signal: sigController.signal });
    expect(accepts.at(-1)).toBeNull();

    const inboxSession = new ClientSession(
      { baseUrl: "https://eve.test", resolveHeaders: async () => new Headers() },
      { inbox: "inbox_keep", sessionId: "session_1", streamIndex: 0 },
    );
    const inlineDelivery = await inboxSession.send("inline");
    expect((await inlineDelivery.result()).reply).toBe("INLINE");
    expect(inboxSession.state.inbox).toBe("inbox_keep");
  });
});
