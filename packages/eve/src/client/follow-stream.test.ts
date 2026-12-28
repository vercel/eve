import { afterEach, describe, expect, it, vi } from "vitest";

import { ClientSessionStrandedError } from "#client/client-error.js";
import { followStreamIterable, followStreamLines, openStreamBody } from "#client/open-stream.js";
import {
  EVE_MESSAGE_STREAM_VERSION,
  EVE_STREAM_TAIL_INDEX_HEADER,
  EVE_STREAM_VERSION_HEADER,
} from "#protocol/session-http.js";

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

const at = "2026-10-09T00:00:00.000Z";
const line = (deliveryId: string) => ({
  at,
  facts: [{ data: { deliveryId }, type: "delivery.admitted" }],
});

function serve(bodies: readonly (readonly unknown[])[], tailIndex?: number) {
  const starts: number[] = [];
  let next = 0;
  vi.spyOn(globalThis, "fetch").mockImplementation(async (request) => {
    const url = new URL(String(request instanceof Request ? request.url : request));
    starts.push(Number(url.searchParams.get("startIndex") ?? "0"));
    const records = bodies[Math.min(next, bodies.length - 1)] ?? [];
    next += 1;
    const headers: Record<string, string> = {
      [EVE_STREAM_VERSION_HEADER]: EVE_MESSAGE_STREAM_VERSION,
    };
    if (tailIndex !== undefined) headers[EVE_STREAM_TAIL_INDEX_HEADER] = String(tailIndex);
    return new Response(records.map((record) => `${JSON.stringify(record)}\n`).join(""), {
      headers,
    });
  });
  return starts;
}

async function read(input: {
  readonly startIndex: number;
  readonly follow?: boolean;
  readonly onCaughtUp?: () => void;
  readonly reconnect?: Parameters<typeof followStreamLines>[0]["reconnect"];
}) {
  const positions: number[] = [];
  for await (const { position } of followStreamLines({
    follow: input.follow,
    onCaughtUp: input.onCaughtUp,
    reconnect: input.reconnect,
    baseUrl: "https://eve.test",
    path: "/eve/v1/session/s/stream",
    resolveHeaders: async () => new Headers(),
    startIndex: input.startIndex,
  })) {
    positions.push(position);
  }
  return positions;
}

function trackStreamCancels() {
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
  return {
    lockedCancels,
    cancelRejections,
    settle: () => Promise.allSettled(cancelPromises),
  };
}

describe("followStreamLines", () => {
  it("stops reconnecting when a stranded stream returns an actionable conflict", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async () =>
      Response.json(
        {
          code: "session_stranded",
          eveVersion: "0.0.1",
          error: "Reset this session to continue.",
        },
        { status: 409 },
      ),
    );
    await expect(read({ startIndex: 0 })).rejects.toThrow(ClientSessionStrandedError);
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it("releases the connection when the stream version is unsupported", async () => {
    let cancelled = false;
    let signal: AbortSignal | undefined;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (_request, init) => {
      signal = init?.signal ?? undefined;
      const body = new ReadableStream<Uint8Array>({
        cancel() {
          cancelled = true;
        },
      });
      return new Response(body, { headers: { [EVE_STREAM_VERSION_HEADER]: "26" } });
    });
    await expect(read({ startIndex: 0 })).rejects.toThrow(
      "Unsupported message stream version: 26.",
    );
    expect(cancelled).toBe(true);
    expect(signal?.aborted).toBe(true);
  });

  it("asks a bounded read not to follow", async () => {
    const urls: URL[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (request) => {
      urls.push(new URL(String(request instanceof Request ? request.url : request)));
      return new Response(`${JSON.stringify(line("a"))}\n`, {
        headers: {
          [EVE_STREAM_TAIL_INDEX_HEADER]: "0",
          [EVE_STREAM_VERSION_HEADER]: EVE_MESSAGE_STREAM_VERSION,
        },
      });
    });
    await expect(read({ follow: false, startIndex: 0 })).resolves.toEqual([0]);
    expect(urls[0]?.searchParams.get("follow")).toBe("false");
  });

  it("stops for good on stream.ended", async () => {
    const starts = serve([[line("a"), line("b"), { $eve: "stream.ended" }]]);
    await expect(read({ startIndex: 0 })).resolves.toEqual([0, 1]);
    expect(starts).toEqual([0]);
  });

  it("reconnects at once from its cursor when a lease ends", async () => {
    const starts = serve([
      [{ $eve: "heartbeat" }, line("a"), { $eve: "stream.lease-ended" }],
      [line("b"), { $eve: "stream.ended" }],
    ]);
    await expect(read({ startIndex: 0 })).resolves.toEqual([0, 1]);
    expect(starts).toEqual([0, 1]);
  });

  it("backs off exponentially after unmarked disconnects and resumes from its cursor", async () => {
    vi.useFakeTimers();
    const starts = serve([
      [line("a")],
      [{ $eve: "heartbeat" }],
      [line("b"), { $eve: "stream.ended" }],
    ]);
    const reading = read({ startIndex: 0 });
    await vi.advanceTimersByTimeAsync(249);
    expect(starts).toEqual([0]);
    await vi.advanceTimersByTimeAsync(1);
    expect(starts).toEqual([0, 1]);
    await vi.advanceTimersByTimeAsync(499);
    expect(starts).toEqual([0, 1]);
    await vi.advanceTimersByTimeAsync(1);
    expect(await reading).toEqual([0, 1]);
    expect(starts).toEqual([0, 1, 1]);
  });

  it("hands off immediately after catching up to tailIndex, then backs off on a later unmarked disconnect", async () => {
    vi.useFakeTimers();
    const starts = serve(
      [[line("a")], [{ $eve: "heartbeat" }], [line("b"), { $eve: "stream.ended" }]],
      0,
    );
    const onCaughtUp = vi.fn();
    const reading = read({ startIndex: 0, onCaughtUp });
    await vi.advanceTimersByTimeAsync(0);
    expect(onCaughtUp).toHaveBeenCalledOnce();
    expect(starts).toEqual([0, 1]);
    await vi.advanceTimersByTimeAsync(249);
    expect(starts).toEqual([0, 1]);
    await vi.advanceTimersByTimeAsync(1);
    expect(await reading).toEqual([0, 1]);
    expect(starts).toEqual([0, 1, 1]);
  });

  it("backs off when a tail-index catch-up response closes before reaching tailIndex", async () => {
    vi.useFakeTimers();
    const starts = serve([[line("a")], [line("b"), { $eve: "stream.ended" }]], 1);
    const onCaughtUp = vi.fn();
    const reading = read({ startIndex: 0, onCaughtUp });
    await vi.advanceTimersByTimeAsync(249);
    expect(onCaughtUp).not.toHaveBeenCalled();
    expect(starts).toEqual([0]);
    await vi.advanceTimersByTimeAsync(1);
    expect(await reading).toEqual([0, 1]);
    expect(onCaughtUp).toHaveBeenCalledOnce();
    expect(starts).toEqual([0, 1]);
  });

  it("backs off when a tail-index catch-up stream disconnects with an error after passing tailIndex", async () => {
    vi.useFakeTimers();
    const starts: number[] = [];
    const encoder = new TextEncoder();
    vi.spyOn(globalThis, "fetch").mockImplementation(async (request) => {
      const url = new URL(String(request instanceof Request ? request.url : request));
      starts.push(Number(url.searchParams.get("startIndex") ?? "0"));
      const headers = {
        [EVE_STREAM_VERSION_HEADER]: EVE_MESSAGE_STREAM_VERSION,
        [EVE_STREAM_TAIL_INDEX_HEADER]: "0",
      };
      if (starts.length === 1) {
        let sent = false;
        const body = new ReadableStream<Uint8Array>({
          pull(controller) {
            if (!sent) {
              sent = true;
              controller.enqueue(encoder.encode(`${JSON.stringify(line("a"))}\n`));
              return;
            }
            controller.error(new Error("terminated"));
          },
        });
        return new Response(body, { headers });
      }
      return new Response(
        `${JSON.stringify(line("b"))}\n${JSON.stringify({ $eve: "stream.ended" })}\n`,
        {
          headers,
        },
      );
    });
    const onCaughtUp = vi.fn();
    const reading = read({ startIndex: 0, onCaughtUp });
    await vi.advanceTimersByTimeAsync(249);
    expect(onCaughtUp).toHaveBeenCalledOnce();
    expect(starts).toEqual([0]);
    await vi.advanceTimersByTimeAsync(1);
    expect(await reading).toEqual([0, 1]);
    expect(starts).toEqual([0, 1]);
  });

  it("retries when fetch rejects with Chromium's TypeError: network error", async () => {
    vi.useFakeTimers();
    let attempts = 0;
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
      attempts += 1;
      if (attempts === 1) throw new TypeError("network error");
      return new Response(
        `${JSON.stringify(line("a"))}\n${JSON.stringify({ $eve: "stream.ended" })}\n`,
        {
          headers: { [EVE_STREAM_VERSION_HEADER]: EVE_MESSAGE_STREAM_VERSION },
        },
      );
    });
    const reading = read({ startIndex: 0 });
    await vi.advanceTimersByTimeAsync(249);
    expect(attempts).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    await expect(reading).resolves.toEqual([0]);
    expect(attempts).toBe(2);
  });

  it("jumps its cursor forward at a position marker", async () => {
    const starts = serve([
      [line("a"), { $eve: "position", next: 5 }, line("f"), { $eve: "stream.ended" }],
    ]);
    await expect(read({ startIndex: 0 })).resolves.toEqual([0, 5]);
    expect(starts).toEqual([0]);
  });

  it("skips a malformed position marker without moving its cursor", async () => {
    const starts = serve([
      [
        line("a"),
        { $eve: "position" },
        { $eve: "position", next: "5" },
        { $eve: "position", next: 2.5 },
        line("b"),
        { $eve: "stream.ended" },
      ],
    ]);
    await expect(read({ startIndex: 0 })).resolves.toEqual([0, 1]);
    expect(starts).toEqual([0]);
  });

  it("stops at once when the session was started on an earlier eve", async () => {
    const fetchMock = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation(async () =>
        Response.json(
          { code: "session_version_unsupported", error: "Start a new session.", ok: false },
          { status: 409 },
        ),
      );
    await expect(read({ startIndex: 0 })).rejects.toMatchObject({
      code: "session_version_unsupported",
    });
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it("rejects legacy records even when an older proxy advertises the current stream version", async () => {
    const starts = serve([
      [
        { type: "message.received", data: {}, meta: { at: "2026-10-10T00:00:00.000Z", id: "old" } },
        { $eve: "stream.ended" },
      ],
    ]);
    await expect(read({ startIndex: 0 })).rejects.toMatchObject({
      code: "session_version_unsupported",
    });
    expect(starts).toEqual([0]);
  });

  it("resolves a tail-relative cursor from the tail the server reports", async () => {
    serve([[line("c"), { $eve: "stream.ended" }]], 2);
    await expect(read({ startIndex: -1 })).resolves.toEqual([2]);
  });

  it("ends a bounded read once it passes the tail it opened at", async () => {
    serve([[line("a"), line("b"), line("c")]], 1);
    await expect(read({ follow: false, startIndex: 0 })).resolves.toEqual([0, 1]);
  });

  it("does not cancel a locked body when OpenedStream.close() runs while a reader holds the lock", async () => {
    const cancels = trackStreamCancels();

    let upstreamCancelled = false;
    let fetchSignal: AbortSignal | undefined;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (_request, init) => {
      fetchSignal = init?.signal ?? undefined;
      return new Response(
        new ReadableStream<Uint8Array>({
          cancel() {
            upstreamCancelled = true;
          },
        }),
        { headers: { [EVE_STREAM_VERSION_HEADER]: EVE_MESSAGE_STREAM_VERSION } },
      );
    });

    const opened = await openStreamBody({
      baseUrl: "https://eve.test",
      path: "/eve/v1/session/s/stream",
      resolveHeaders: async () => new Headers(),
      startIndex: 0,
    });
    const body = opened.response.body!;
    const reader = body.getReader();
    opened.close();
    await cancels.settle();

    expect(body.locked).toBe(true);
    expect(fetchSignal?.aborted).toBe(true);
    expect(cancels.lockedCancels).toEqual([]);
    expect(cancels.cancelRejections).toEqual([]);

    await reader.cancel();
    reader.releaseLock();
    expect(upstreamCancelled).toBe(true);
    expect(body.locked).toBe(false);
  });

  it.each(["abort-while-reading", "abort-while-yielded", "early-break", "idle-timeout"] as const)(
    "cancels through the active reader and releases the lock on %s",
    async (mode) => {
      if (mode === "idle-timeout") vi.useFakeTimers();

      const cancels = trackStreamCancels();
      const readerCancelSpy = vi.spyOn(ReadableStreamDefaultReader.prototype, "cancel");

      const encoder = new TextEncoder();
      let upstreamCancelCount = 0;
      let body: ReadableStream<Uint8Array> | undefined;
      let fetchSignal: AbortSignal | undefined;
      vi.spyOn(globalThis, "fetch").mockImplementation(async (_request, init) => {
        fetchSignal = init?.signal ?? undefined;
        body = new ReadableStream<Uint8Array>({
          start(controller) {
            if (mode === "abort-while-yielded") {
              controller.enqueue(
                encoder.encode(`${JSON.stringify(line("a"))}\n${JSON.stringify(line("b"))}\n`),
              );
            } else if (mode !== "idle-timeout") {
              controller.enqueue(encoder.encode(`${JSON.stringify(line("a"))}\n`));
            }
          },
          cancel() {
            upstreamCancelCount += 1;
          },
        });
        return new Response(body, {
          headers: { [EVE_STREAM_VERSION_HEADER]: EVE_MESSAGE_STREAM_VERSION },
        });
      });

      const controller = new AbortController();
      const seen: number[] = [];
      const run = (async () => {
        for await (const { position } of followStreamLines({
          baseUrl: "https://eve.test",
          path: "/eve/v1/session/s/stream",
          reconnect: false,
          resolveHeaders: async () => new Headers(),
          signal: controller.signal,
          startIndex: 0,
          streamReadIdleTimeoutMs: mode === "idle-timeout" ? 20 : undefined,
        })) {
          seen.push(position);
          if (mode === "abort-while-yielded") {
            controller.abort();
          } else if (mode === "early-break") {
            break;
          } else if (mode === "abort-while-reading") {
            queueMicrotask(() => controller.abort());
          }
        }
      })();

      if (mode === "idle-timeout") {
        await vi.advanceTimersByTimeAsync(20);
      }
      await run;
      await cancels.settle();

      expect(seen).toEqual(mode === "idle-timeout" ? [] : [0]);
      expect(upstreamCancelCount).toBe(1);
      expect(readerCancelSpy).toHaveBeenCalledTimes(1);
      expect(body?.locked).toBe(false);
      expect(fetchSignal?.aborted).toBe(true);
      expect(cancels.lockedCancels).toEqual([]);
      expect(cancels.cancelRejections).toEqual([]);
    },
  );

  it("cancels the response body without invoking onOpen when aborted while fetch is resolving", async () => {
    const cancels = trackStreamCancels();

    const pendingResponse = Promise.withResolvers<Response>();
    let upstreamCancelled = false;
    let body: ReadableStream<Uint8Array> | undefined;
    let fetchSignal: AbortSignal | undefined;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (_request, init) => {
      fetchSignal = init?.signal ?? undefined;
      return await pendingResponse.promise;
    });

    const controller = new AbortController();
    const onOpen = vi.fn();
    const onCaughtUp = vi.fn();
    const reading = (async () => {
      for await (const _ of followStreamLines({
        baseUrl: "https://eve.test",
        onCaughtUp,
        onOpen,
        path: "/eve/v1/session/s/stream",
        resolveHeaders: async () => new Headers(),
        signal: controller.signal,
        startIndex: 0,
      })) {
        void _;
      }
    })();

    await vi.waitFor(() => expect(fetchSignal).toBeDefined());
    controller.abort();
    body = new ReadableStream<Uint8Array>({
      cancel() {
        upstreamCancelled = true;
      },
    });
    pendingResponse.resolve(
      new Response(body, {
        headers: {
          [EVE_STREAM_TAIL_INDEX_HEADER]: "-1",
          [EVE_STREAM_VERSION_HEADER]: EVE_MESSAGE_STREAM_VERSION,
        },
      }),
    );

    await reading;
    await cancels.settle();

    expect(onOpen).not.toHaveBeenCalled();
    expect(onCaughtUp).not.toHaveBeenCalled();
    expect(upstreamCancelled).toBe(true);
    expect(body.locked).toBe(false);
    expect(fetchSignal?.aborted).toBe(true);
    expect(cancels.lockedCancels).toEqual([]);
    expect(cancels.cancelRejections).toEqual([]);
  });

  it("keeps durable cursor on live progress transport records while advancing persisted progress", async () => {
    const delta = (text: string) => ({
      data: { delta: text, partId: "part-1" },
      type: "content.delta",
    });
    const starts = serve([
      [
        line("d1"),
        { $eve: "progress", progress: delta("live-1") },
        { $eve: "progress", progress: delta("live-2") },
        { $eve: "stream.lease-ended" },
      ],
      [{ progress: delta("persisted") }, line("d2"), { $eve: "stream.ended" }],
    ]);

    const observed: {
      readonly cursor: number;
      readonly line: number;
      readonly index: number;
      readonly type: string;
    }[] = [];
    for await (const { cursor, event } of followStreamIterable({
      baseUrl: "https://eve.test",
      path: "/eve/v1/session/s/stream",
      resolveHeaders: async () => new Headers(),
      startIndex: 0,
    })) {
      observed.push({
        cursor,
        index: event.meta.position.index,
        line: event.meta.position.line,
        type: event.type,
      });
    }

    expect(starts).toEqual([0, 1]);
    expect(observed).toEqual([
      { cursor: 1, index: 0, line: 0, type: "delivery.admitted" },
      { cursor: 1, index: 1, line: 0, type: "content.delta" },
      { cursor: 1, index: 2, line: 0, type: "content.delta" },
      { cursor: 2, index: 0, line: 1, type: "content.delta" },
      { cursor: 3, index: 0, line: 2, type: "delivery.admitted" },
    ]);
  });

  it("aborts and retries hanging stream opens after headersTimeoutMs", async () => {
    vi.useFakeTimers();
    let attempts = 0;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (_request, init) => {
      attempts += 1;
      if (attempts === 1) {
        return await new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => {
            reject(init.signal?.reason ?? new DOMException("Aborted", "AbortError"));
          });
        });
      }
      return new Response(
        `${JSON.stringify(line("a"))}\n${JSON.stringify({ $eve: "stream.ended" })}\n`,
        {
          headers: {
            [EVE_STREAM_VERSION_HEADER]: EVE_MESSAGE_STREAM_VERSION,
          },
        },
      );
    });

    const reading = read({
      reconnect: { baseDelayMs: 50, headersTimeoutMs: 100, maxAttempts: 2 },
      startIndex: 0,
    });
    await vi.advanceTimersByTimeAsync(100);
    await vi.advanceTimersByTimeAsync(50);
    expect(await reading).toEqual([0]);
    expect(attempts).toBe(2);
  });

  it("fails a following stream after maxConsecutiveDisconnects unless position advances", async () => {
    vi.useFakeTimers();
    const starts = serve([[{ $eve: "position", next: 1 }], [{ $eve: "position", next: 2 }], []]);

    const reading = read({
      reconnect: { baseDelayMs: 10, maxConsecutiveDisconnects: 2, maxDelayMs: 10 },
      startIndex: 0,
    });
    const rejection = expect(reading).rejects.toThrow(
      "The session stream kept disconnecting without making progress.",
    );
    await vi.advanceTimersByTimeAsync(2000);
    await rejection;
    expect(starts).toEqual([0, 1, 2]);
  });

  it("keeps bounded reads constrained by maxAttempts even when maxConsecutiveDisconnects is larger", async () => {
    vi.useFakeTimers();
    const starts = serve([[], [], []], 1);

    const reading = read({
      follow: false,
      reconnect: { baseDelayMs: 10, maxAttempts: 1, maxConsecutiveDisconnects: 3, maxDelayMs: 10 },
      startIndex: 0,
    });
    const rejection = expect(reading).rejects.toThrow(
      "The session stream kept disconnecting before the read reached its tail.",
    );
    await vi.advanceTimersByTimeAsync(2000);
    await rejection;
    expect(starts).toEqual([0]);
  });

  it("survives more than 12 consecutive disconnects when maxAttempts is unbounded and honors maxDelayMs", async () => {
    vi.useFakeTimers();
    let calls = 0;
    const reconnectStates: boolean[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
      calls += 1;
      if (calls <= 15) {
        return new Response("service unavailable", { status: 503 });
      }
      return new Response(
        [line("d0"), { $eve: "stream.ended" }]
          .map((record) => `${JSON.stringify(record)}\n`)
          .join(""),
        { headers: { [EVE_STREAM_VERSION_HEADER]: EVE_MESSAGE_STREAM_VERSION } },
      );
    });

    const positions: number[] = [];
    const reading = (async () => {
      for await (const { position } of followStreamLines({
        baseUrl: "https://eve.test",
        onReconnectChange: (reconnecting) => {
          if (reconnectStates.at(-1) !== reconnecting) reconnectStates.push(reconnecting);
        },
        path: "/eve/v1/session/s/stream",
        reconnect: { baseDelayMs: 5, maxAttempts: Number.POSITIVE_INFINITY, maxDelayMs: 20 },
        resolveHeaders: async () => new Headers(),
        startIndex: 0,
      })) {
        positions.push(position);
      }
    })();
    await vi.advanceTimersByTimeAsync(500);
    await reading;
    expect(positions).toEqual([0]);
    expect(calls).toBe(16);
    expect(reconnectStates).toEqual([true, false]);
  });
});
