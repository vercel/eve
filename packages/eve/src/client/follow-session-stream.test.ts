import { afterEach, describe, expect, it, vi } from "vitest";

import type { InternalSession as Session } from "#channel/session.js";
import { ClientError } from "#client/client-error.js";
import {
  followSessionStream,
  type FollowedSessionStreamEvent,
  type FollowSessionStreamInput,
} from "#client/follow-session-stream.js";
import { createSessionStreamResponse } from "#eve-channel/request.js";
import { EVE_MESSAGE_STREAM_VERSION, EVE_STREAM_VERSION_HEADER } from "#protocol/session-http.js";

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

const at = "2026-10-09T00:00:00.000Z";
const line = (deliveryId: string) => ({
  at,
  facts: [{ data: { deliveryId }, type: "delivery.admitted" }],
});
const BASE = "https://api.test";
const PATH = "/api/agents/agent_1/trace";
const RECONNECT = { baseDelayMs: 1, maxAttempts: 3 } as const;

let sessionCount = 0;

/** An in-memory session whose open streams receive lines appended later, like a live one. */
function liveSession(initial: readonly unknown[], options: { readonly hasOwner?: boolean } = {}) {
  const lines = [...initial];
  const open = new Set<ReadableStreamDefaultController<unknown>>();
  let ended = false;
  sessionCount += 1;
  const session = {
    id: `session_follow_${sessionCount}`,
    async getLineStream({
      follow,
      startIndex,
    }: {
      readonly follow?: boolean;
      readonly startIndex: number;
    }) {
      let controller!: ReadableStreamDefaultController<unknown>;
      return new ReadableStream<unknown>({
        start(c) {
          controller = c;
          for (const stored of lines.slice(startIndex)) c.enqueue(stored);
          if (follow === false || ended) c.close();
          else open.add(c);
        },
        cancel: () => void open.delete(controller),
      });
    },
    async getStreamTailIndex() {
      return lines.length - 1;
    },
    hasRunnableOwner: async () => options.hasOwner ?? !ended,
  };
  return {
    session: session as unknown as Session,
    push(...more: unknown[]) {
      for (const stored of more) {
        lines.push(stored);
        for (const c of open) c.enqueue(stored);
      }
    },
    end() {
      ended = true;
      for (const c of open) c.close();
      open.clear();
    },
  };
}

type Wrap = (response: Response, call: number) => Response | Promise<Response>;

/** Serves the real `createSessionStreamResponse` behind `fetch`, optionally altering a response. */
function serve(session: Session, wrap?: Wrap) {
  const urls: URL[] = [];
  const headers: Headers[] = [];
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const request = new Request(String(input), {
      headers: init?.headers,
      signal: init?.signal as AbortSignal | undefined,
    });
    urls.push(new URL(request.url));
    headers.push(request.headers);
    const response = await createSessionStreamResponse(request, session);
    return wrap === undefined ? response : wrap(response, urls.length);
  });
  return { headers, starts: () => urls.map((url) => url.searchParams.get("startIndex")), urls };
}

/** Passes through the first `count` data lines of a response, then closes without `stream.ended`. */
function cutAfter(count: number, isData: (record: unknown) => boolean): Wrap {
  return (response, call) => {
    if (call !== 1) return response;
    const decoder = new TextDecoder();
    const encoder = new TextEncoder();
    const reader = response.body!.getReader();
    let seen = 0;
    let buffered = "";
    const body = new ReadableStream<Uint8Array>({
      async pull(controller) {
        const { done, value } = await reader.read();
        if (done) return controller.close();
        buffered += decoder.decode(value, { stream: true });
        const complete = buffered.slice(0, buffered.lastIndexOf("\n") + 1);
        buffered = buffered.slice(complete.length);
        for (const text of complete.split("\n").filter((entry) => entry.length > 0)) {
          controller.enqueue(encoder.encode(`${text}\n`));
          if (isData(JSON.parse(text))) seen += 1;
          if (seen >= count) {
            void reader.cancel().catch(() => {});
            return controller.close();
          }
        }
      },
      cancel: () => reader.cancel(),
    });
    return new Response(body, { headers: response.headers });
  };
}

const isLine = (record: unknown) =>
  typeof record === "object" && record !== null && !("$eve" in record);
const isPosition = (record: unknown) =>
  typeof record === "object" && record !== null && "$eve" in record && record.$eve === "position";

function follow(overrides: Partial<FollowSessionStreamInput> = {}) {
  return followSessionStream({
    baseUrl: BASE,
    path: PATH,
    startIndex: 0,
    reconnect: RECONNECT,
    ...overrides,
  });
}

const deliveryIds = (events: readonly FollowedSessionStreamEvent[]) =>
  events.map(({ event }) => (event.data as { deliveryId?: string }).deliveryId);
const cursors = (events: readonly FollowedSessionStreamEvent[]) =>
  events.map(({ cursor }) => cursor);

/** Collects a read while advancing fake timers, so heartbeats, leases and backoff run. */
async function collect(
  iterable: AsyncIterable<FollowedSessionStreamEvent>,
  onEvent?: (events: FollowedSessionStreamEvent[]) => void,
) {
  const events: FollowedSessionStreamEvent[] = [];
  let finished = false;
  const done = (async () => {
    try {
      for await (const item of iterable) {
        events.push(item);
        onEvent?.(events);
      }
    } finally {
      finished = true;
    }
  })();
  const settled = done.then(
    () => undefined,
    () => undefined,
  );
  while (!finished) await vi.advanceTimersByTimeAsync(1_000);
  await settled;
  await done;
  return events;
}

describe("followSessionStream", () => {
  it("reads a whole session and ends when the stream ends", async () => {
    vi.useFakeTimers();
    const { session, end } = liveSession([line("a"), line("b"), line("c")]);
    end();
    const { starts, urls } = serve(session);

    const events = await collect(follow());

    expect(deliveryIds(events)).toEqual(["a", "b", "c"]);
    expect(cursors(events)).toEqual([1, 2, 3]);
    expect(starts()).toEqual([null]);
    expect(urls[0]!.pathname).toBe(PATH);
  });

  it("sends the caller's headers and query on every connection, resolving a function each time", async () => {
    vi.useFakeTimers();
    const { session, end } = liveSession([line("a"), line("b")]);
    end();
    const { headers, urls } = serve(session, cutAfter(1, isLine));
    let tokens = 0;

    const events = await collect(
      follow({
        headers: async () => ({ authorization: `Bearer token_${++tokens}` }),
        searchParams: { view: "trace" },
      }),
    );

    expect(deliveryIds(events)).toEqual(["a", "b"]);
    expect(headers.map((entry) => entry.get("authorization"))).toEqual([
      "Bearer token_1",
      "Bearer token_2",
    ]);
    expect(urls.map((url) => url.searchParams.get("view"))).toEqual(["trace", "trace"]);
    expect(urls[1]!.searchParams.get("startIndex")).toBe("1");
  });

  it("resumes at the next line after a connection is cut, without losing or repeating an event", async () => {
    vi.useFakeTimers();
    const { session, end } = liveSession([line("a"), line("b"), line("c"), line("d")]);
    end();
    const { starts } = serve(session, cutAfter(2, isLine));

    const events = await collect(follow());

    expect(deliveryIds(events)).toEqual(["a", "b", "c", "d"]);
    expect(cursors(events)).toEqual([1, 2, 3, 4]);
    expect(starts()).toEqual([null, "2"]);
  });

  it("reconnects when the lease ends and picks up lines written meanwhile", async () => {
    vi.useFakeTimers();
    const live = liveSession([line("a"), line("b")]);
    const { starts } = serve(live.session);

    const events = await collect(follow(), (seen) => {
      if (seen.length === 2) {
        live.push(line("c"));
        setTimeout(() => live.end(), 61_000);
      }
    });

    expect(deliveryIds(events)).toEqual(["a", "b", "c"]);
    expect(cursors(events)).toEqual([1, 2, 3]);
    expect(starts()[1]).toBe("3");
    expect(starts().length).toBeGreaterThanOrEqual(2);
  });

  it("advances the cursor past a position marker", async () => {
    vi.useFakeTimers();
    const v26 = (type: string, data: object) => ({
      data: { sequence: 0, turnId: "turn_0", ...data },
      meta: { at, deliveryIds: ["delivery_1"] },
      type,
    });
    const live = liveSession([
      { data: {}, meta: { at }, type: "session.started" },
      v26("turn.started", {}),
      v26("message.received", { message: "Alice asks." }),
      v26("message.appended", { messageDelta: "Hi", stepIndex: 0 }),
    ]);
    live.end();
    const { starts } = serve(live.session, cutAfter(1, isPosition));

    const events = await collect(follow());

    expect(events.length).toBeGreaterThan(0);
    expect(starts()).toEqual([null, "4"]);
  });

  it("skips a malformed line but counts its position", async () => {
    vi.useFakeTimers();
    const { session, end } = liveSession([line("a"), { not: "a line" }, line("c")]);
    end();
    const { starts } = serve(session, cutAfter(3, isLine));

    const events = await collect(follow());

    expect(deliveryIds(events)).toEqual(["a", "c"]);
    expect(cursors(events)).toEqual([1, 3]);
    expect(starts()).toEqual([null, "3"]);
  });

  it("delivers a second turn that arrives after the first on the same connection", async () => {
    vi.useFakeTimers();
    const live = liveSession([line("turn_1")]);
    const { starts } = serve(live.session);

    const events = await collect(follow(), (seen) => {
      if (seen.length === 1) setTimeout(() => live.push(line("turn_2")), 15_000);
      if (seen.length === 2) setTimeout(() => live.end(), 15_000);
    });

    expect(deliveryIds(events)).toEqual(["turn_1", "turn_2"]);
    expect(cursors(events)).toEqual([1, 2]);
    expect(starts()).toEqual([null]);
  });

  it("stops with an error when connections keep closing after a heartbeat", async () => {
    vi.useFakeTimers();
    const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(
      async () =>
        new Response('{"$eve":"heartbeat"}\n', {
          headers: { [EVE_STREAM_VERSION_HEADER]: EVE_MESSAGE_STREAM_VERSION },
        }),
    );

    const failure = collect(follow()).then(
      () => undefined,
      (error: unknown) => error,
    );

    expect((await failure) as Error).toMatchObject({
      message: expect.stringContaining("kept closing without delivering an event"),
    });
    expect(fetchMock).toHaveBeenCalledTimes(RECONNECT.maxAttempts);
  });

  it("throws a 403 at once without retrying", async () => {
    vi.useFakeTimers();
    const fetchMock = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation(async () => Response.json({ error: "Forbidden" }, { status: 403 }));

    const failure = collect(follow()).then(
      () => undefined,
      (error: unknown) => error,
    );
    const error = await failure;

    expect(error).toBeInstanceOf(ClientError);
    expect((error as ClientError).status).toBe(403);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("throws the last status after the retry budget for a retryable status", async () => {
    vi.useFakeTimers();
    const fetchMock = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation(async () => Response.json({ error: "Down" }, { status: 503 }));

    const error = await collect(follow()).then(
      () => undefined,
      (caught: unknown) => caught,
    );

    expect((error as ClientError).status).toBe(503);
    expect(fetchMock).toHaveBeenCalledTimes(RECONNECT.maxAttempts);
  });

  it("ends without error when the caller aborts", async () => {
    vi.useFakeTimers();
    const live = liveSession([line("a")]);
    serve(live.session);
    const controller = new AbortController();

    const events = await collect(follow({ signal: controller.signal }), () => controller.abort());

    expect(deliveryIds(events)).toEqual(["a"]);
  });
});
