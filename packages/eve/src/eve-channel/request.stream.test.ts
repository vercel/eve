import { afterEach, describe, expect, it, vi } from "vitest";

import type { InternalSession as Session } from "#channel/session.js";
import { SessionStrandedError } from "#shared/session-stranded-error.js";
import { rememberCurrentSession } from "#backcompat/v26/eve-channel-stream.js";
import { createSessionStreamResponse } from "#eve-channel/request.js";
import { EVE_STREAM_TAIL_INDEX_HEADER } from "#protocol/session-http.js";

afterEach(() => vi.useRealTimers());

const at = "2026-10-09T00:00:00.000Z";
const line = (deliveryId: string) => ({
  at,
  facts: [{ data: { deliveryId }, type: "delivery.admitted" }],
});

let sessionCount = 0;

function sessionOf(
  lines: readonly unknown[],
  options: { readonly id?: string; readonly open?: boolean } = {},
) {
  const starts: number[] = [];
  const cancels: number[] = [];
  const follows: (boolean | undefined)[] = [];
  let tailLookups = 0;
  sessionCount += 1;
  const session = {
    id: options.id ?? `session_${sessionCount}`,
    async getLineStream({
      follow,
      startIndex,
    }: {
      readonly follow?: boolean;
      readonly startIndex: number;
    }) {
      starts.push(startIndex);
      follows.push(follow);
      return new ReadableStream<unknown>({
        start(controller) {
          for (const stored of lines.slice(startIndex)) controller.enqueue(stored);
          if (options.open !== true) controller.close();
        },
        cancel: () => void cancels.push(startIndex),
      });
    },
    async getStreamTailIndex() {
      tailLookups += 1;
      return lines.length - 1;
    },
  };
  return {
    cancels,
    follows,
    session: session as Session,
    starts,
    tailLookups: () => tailLookups,
  };
}

async function records(response: Response): Promise<unknown[]> {
  return (await response.text())
    .split("\n")
    .filter((text) => text.length > 0)
    .map((text) => JSON.parse(text) as unknown);
}

function earlierEveSessionReadingFirstLine(read: () => Promise<ReadableStream<unknown>>): Session {
  const { session } = sessionOf([
    { data: {}, meta: { at }, type: "session.started" },
    { data: { sequence: 0, turnId: "turn_0" }, meta: { at }, type: "turn.started" },
    {
      data: { message: "Alice asks.", sequence: 0, turnId: "turn_0" },
      meta: { at, deliveryIds: ["delivery_1"] },
      type: "message.received",
    },
  ]);
  return {
    ...session,
    getLineStream: (options) =>
      options?.startIndex === 0 ? read() : session.getLineStream(options),
  };
}

const catchUpRead = () =>
  new Request("https://eve.test/eve/v1/session/session_1/stream?follow=false&startIndex=1");

describe("createSessionStreamResponse", () => {
  it("bounds a historical read at the durable tail and asks for it without following", async () => {
    const { follows, session } = sessionOf([line("a"), line("b")], { open: true });
    const response = await createSessionStreamResponse(
      new Request("https://eve.test/eve/v1/session/session_1/stream?follow=false"),
      session,
    );
    expect(response.headers.get(EVE_STREAM_TAIL_INDEX_HEADER)).toBe("1");
    expect(follows).toEqual([false]);
    expect(await records(response)).toEqual([{ $eve: "heartbeat" }, line("a"), line("b")]);
  });

  it("answers a stranded session's follow with a final 409", async () => {
    const { session } = sessionOf([]);
    const stranded: Session = {
      ...session,
      getLineStream: () =>
        Promise.reject(new SessionStrandedError({ eveVersion: "0.0.1" }, "Reset it.")),
    };
    const response = await createSessionStreamResponse(
      new Request("https://eve.test/eve/v1/session/session_1/stream"),
      stranded,
    );
    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toMatchObject({
      code: "session_stranded",
      eveVersion: "0.0.1",
    });
  });

  it("serves a stream an earlier eve recorded as v27 lines, keeping stored positions", async () => {
    const v26 = (type: string, data: object) => ({
      data: { sequence: 0, turnId: "turn_0", ...data },
      meta: { at, deliveryIds: ["delivery_1"] },
      type,
    });
    const { session, starts } = sessionOf([
      { data: {}, meta: { at }, type: "session.started" },
      v26("turn.started", {}),
      v26("message.received", { message: "Alice asks." }),
      v26("message.appended", { messageDelta: "Hi", stepIndex: 0 }),
    ]);
    const response = await createSessionStreamResponse(
      new Request("https://eve.test/eve/v1/session/session_1/stream?follow=false&startIndex=2"),
      session,
    );
    expect(response.status).toBe(200);
    expect(starts.at(-1)).toBe(0);
    expect(await records(response)).toEqual([
      { $eve: "heartbeat" },
      {
        at,
        facts: [
          {
            data: {
              deliveryId: "delivery_1",
              parts: [{ kind: "text", text: "Alice asks." }],
              turnId: "turn_0",
            },
            scope: { turnId: "turn_0" },
            type: "delivery.consumed",
          },
        ],
      },
      { $eve: "position", next: 4 },
    ]);
  });

  it("ends a follow of an earlier eve's session at the tail once nothing owns it", async () => {
    const v26 = { data: {}, meta: { at }, type: "session.started" };
    const followed = async (hasRunnableOwner: boolean) => {
      const { follows, session } = sessionOf([v26], { open: hasRunnableOwner });
      const response = await createSessionStreamResponse(
        new Request("https://eve.test/eve/v1/session/session_1/stream"),
        { ...session, hasRunnableOwner: async () => hasRunnableOwner } as Session,
      );
      return { follows, response };
    };

    const ended = await followed(false);
    expect(ended.follows.at(-1)).toBe(false);
    expect((await records(ended.response)).at(-1)).toEqual({ $eve: "stream.ended" });

    const live = await followed(true);
    expect(live.follows.at(-1)).toBe(true);
    await live.response.body?.cancel();
  });

  it("fails a read with a retryable 503 when the first line can't be read", async () => {
    const session = earlierEveSessionReadingFirstLine(() =>
      Promise.reject(new Error("Transient read failure.")),
    );
    const response = await createSessionStreamResponse(catchUpRead(), session);
    expect(response.status).toBe(503);
  });

  it("fails a read with a retryable 503 when the first line is too slow", async () => {
    vi.useFakeTimers();
    const session = earlierEveSessionReadingFirstLine(async () => new ReadableStream());
    const response = createSessionStreamResponse(catchUpRead(), session);
    await vi.advanceTimersByTimeAsync(5_000);
    expect((await response).status).toBe(503);
  });

  it("fails a followed read past line 0 with a retryable 503 when both version-check reads fail", async () => {
    const session = earlierEveSessionReadingFirstLine(() =>
      Promise.reject(new Error("Transient read failure.")),
    );
    const response = await createSessionStreamResponse(
      new Request("https://eve.test/eve/v1/session/session_1/stream?startIndex=1"),
      session,
    );
    expect(response.status).toBe(503);
  });

  it.each([0, 6_000])(
    "stops a version check of an empty stream at its timeout, opened after %ims",
    async (openDelayMs) => {
      vi.useFakeTimers();
      const { cancels, session } = sessionOf([], { open: true });
      const slow = {
        ...session,
        getLineStream: async (options: {
          readonly follow?: boolean;
          readonly startIndex: number;
        }) => {
          if (options.startIndex === 0)
            await new Promise((resolve) => setTimeout(resolve, openDelayMs));
          return await session.getLineStream(options);
        },
      } as Session;
      const response = createSessionStreamResponse(
        new Request("https://eve.test/eve/v1/session/session_1/stream?startIndex=1"),
        slow,
      );
      await vi.advanceTimersByTimeAsync(6_001);
      await (await response).body?.cancel();
      expect(cancels).toEqual(expect.arrayContaining([0, 1]));
    },
  );

  it("checks the version of a stranded earlier eve's session resumed past its first line", async () => {
    const v26 = { data: {}, meta: { at }, type: "session.started" };
    const { session } = sessionOf([v26, v26, v26]);
    const stranded = {
      ...session,
      getLineStream: (options: { readonly follow?: boolean; readonly startIndex: number }) =>
        options.follow === false
          ? session.getLineStream(options)
          : Promise.reject(new SessionStrandedError({ eveVersion: "0.0.1" }, "Reset it.")),
      hasRunnableOwner: async () => false,
    } as Session;
    const response = await createSessionStreamResponse(
      new Request("https://eve.test/eve/v1/session/session_1/stream?startIndex=2"),
      stranded,
    );
    expect(response.status).toBe(200);
    expect((await records(response)).at(-1)).toEqual({ $eve: "stream.ended" });
  });

  it("answers a missing session resumed past its first line without a bounded version check", async () => {
    const { follows, session } = sessionOf([]);
    const missing = Object.assign(new Error("Run not found."), {
      name: "WorkflowRunNotFoundError",
    });
    const gone = {
      ...session,
      getLineStream: async (options: {
        readonly follow?: boolean;
        readonly startIndex: number;
      }) => {
        await session.getLineStream(options);
        throw missing;
      },
    } as Session;
    const response = await createSessionStreamResponse(
      new Request("https://eve.test/eve/v1/session/session_1/stream?startIndex=2"),
      gone,
    );
    expect(response.status).toBe(404);
    expect(follows).toEqual([true, true]);
  });

  it.fails("reconnects a followed earlier eve's session without reading its history again", async () => {
    vi.useFakeTimers();
    const v26 = (type: string, data: object) => ({
      data: { sequence: 0, turnId: "turn_0", ...data },
      meta: { at, deliveryIds: ["delivery_1"] },
      type,
    });
    const stored: unknown[] = [
      { data: {}, meta: { at }, type: "session.started" },
      v26("turn.started", {}),
      v26("message.received", { message: "Alice asks." }),
    ];
    const { session, starts } = sessionOf(stored, { open: true });
    const owned = { ...session, hasRunnableOwner: async () => true, id: "session_v26" } as Session;
    const followedLease = async (startIndex: number) => {
      const response = await createSessionStreamResponse(
        new Request(`https://eve.test/eve/v1/session/session_v26/stream?startIndex=${startIndex}`),
        owned,
      );
      const body = records(response);
      await vi.advanceTimersByTimeAsync(60_000);
      return (await body).filter((record) => JSON.stringify(record) !== '{"$eve":"heartbeat"}');
    };

    expect((await followedLease(0)).at(-1)).toEqual({ $eve: "stream.lease-ended" });
    stored.push(v26("turn.completed", {}));
    const reconnected = await followedLease(3);

    const full = sessionOf(stored);
    const [, completed] = await records(
      await createSessionStreamResponse(
        new Request(
          "https://eve.test/eve/v1/session/session_full/stream?follow=false&startIndex=3",
        ),
        { ...full.session, id: "session_full" } as Session,
      ),
    );
    expect(reconnected).toEqual([completed, { $eve: "stream.lease-ended" }]);
    expect(starts.at(-1)).toBe(3);
  });

  it("checks a session's version once, after reading a current first line", async () => {
    const { follows, session, starts } = sessionOf([line("a"), line("b")]);
    const read = async (startIndex: number) =>
      await records(
        await createSessionStreamResponse(
          new Request(`https://eve.test/eve/v1/session/s/stream?startIndex=${startIndex}`),
          session,
        ),
      );

    expect(await read(1)).toEqual([{ $eve: "heartbeat" }, line("b"), { $eve: "stream.ended" }]);
    expect(starts).toEqual([1, 0]);
    expect(follows).toEqual([true, true]);
    expect(await read(1)).toEqual([{ $eve: "heartbeat" }, line("b"), { $eve: "stream.ended" }]);
    expect(starts).toEqual([1, 0, 1]);
  });

  it("checks no version for a session this eve created", async () => {
    const { session, starts } = sessionOf([line("a")]);
    rememberCurrentSession(session.id);
    await records(
      await createSessionStreamResponse(
        new Request("https://eve.test/eve/v1/session/s/stream?startIndex=0"),
        session,
      ),
    );
    expect(starts).toEqual([0]);
  });

  it("serves a fresh stream with no lines yet without a version check failing it", async () => {
    const { session } = sessionOf([]);
    const response = await createSessionStreamResponse(
      new Request("https://eve.test/eve/v1/session/session_1/stream?follow=false"),
      session,
    );
    expect(response.status).toBe(200);
    expect(await records(response)).toEqual([{ $eve: "heartbeat" }]);
  });

  it("opens with a heartbeat, serves the lines, and ends a finished stream with stream.ended", async () => {
    const { session } = sessionOf([line("a"), line("b")]);
    const response = await createSessionStreamResponse(
      new Request("https://eve.test/eve/v1/session/session_1/stream"),
      session,
    );
    expect(await records(response)).toEqual([
      { $eve: "heartbeat" },
      line("a"),
      line("b"),
      { $eve: "stream.ended" },
    ]);
  });

  it("follows a session without resolving a tail it does not report", async () => {
    const { session, tailLookups } = sessionOf([line("a")]);
    const response = await createSessionStreamResponse(
      new Request("https://eve.test/eve/v1/session/session_1/stream"),
      session,
    );
    expect(response.headers.get(EVE_STREAM_TAIL_INDEX_HEADER)).toBeNull();
    expect(tailLookups()).toBe(0);
    expect(await records(response)).toEqual([
      { $eve: "heartbeat" },
      line("a"),
      { $eve: "stream.ended" },
    ]);
  });

  it("reads from a tail-relative cursor, and bounds a read at the tail it reports", async () => {
    const { session, starts } = sessionOf([line("a"), line("b"), line("c")], { open: true });
    const response = await createSessionStreamResponse(
      new Request(
        "https://eve.test/eve/v1/session/session_1/stream?startIndex=-2&includeTailIndex=1",
      ),
      session,
    );
    expect(response.headers.get(EVE_STREAM_TAIL_INDEX_HEADER)).toBe("2");
    expect(starts).toEqual([0, 1]);
    expect(await records(response)).toEqual([{ $eve: "heartbeat" }, line("b"), line("c")]);
  });

  it("sends heartbeats while quiet, and ends its lease so the reader reconnects", async () => {
    vi.useFakeTimers();
    const { session } = sessionOf([line("a")], { open: true });
    const response = await createSessionStreamResponse(
      new Request("https://eve.test/eve/v1/session/session_1/stream"),
      session,
    );
    const body = records(response);
    await vi.advanceTimersByTimeAsync(60_000);
    const received = await body;
    expect(received[0]).toEqual({ $eve: "heartbeat" });
    expect(received[1]).toEqual(line("a"));
    expect(
      received.filter((record) => JSON.stringify(record) === '{"$eve":"heartbeat"}').length,
    ).toBeGreaterThan(1);
    expect(received.at(-1)).toEqual({ $eve: "stream.lease-ended" });
  });

  it("skips the startIndex=0 read when run attributes report stream version 27", async () => {
    const { session, starts } = sessionOf([line("a"), line("b"), line("c")]);
    let versionLookups = 0;
    const attributed: Session = {
      ...session,
      async getStreamVersion() {
        versionLookups += 1;
        return "27";
      },
    };
    const read = async () =>
      await records(
        await createSessionStreamResponse(
          new Request(
            `https://eve.test/eve/v1/session/${attributed.id}/stream?follow=false&startIndex=2`,
          ),
          attributed,
        ),
      );

    expect(await read()).toEqual([{ $eve: "heartbeat" }, line("c")]);
    expect(starts).toEqual([2]);
    expect(versionLookups).toBe(1);

    expect(await read()).toEqual([{ $eve: "heartbeat" }, line("c")]);
    expect(starts).toEqual([2, 2]);
    expect(versionLookups).toBe(1);
  });

  it("falls back to reading line 0 when getStreamVersion reports an earlier stream version", async () => {
    const v26 = (type: string, data: object) => ({
      data: { sequence: 0, turnId: "turn_0", ...data },
      meta: { at, deliveryIds: ["delivery_1"] },
      type,
    });
    const { session, starts } = sessionOf([
      { data: {}, meta: { at }, type: "session.started" },
      v26("turn.started", {}),
      v26("message.received", { message: "Alice asks." }),
    ]);
    const attributed: Session = {
      ...session,
      async getStreamVersion() {
        return "26";
      },
    };
    const response = await createSessionStreamResponse(
      new Request(
        `https://eve.test/eve/v1/session/${attributed.id}/stream?follow=false&startIndex=2`,
      ),
      attributed,
    );
    expect(response.status).toBe(200);
    expect(starts).toEqual([2, 0, 0]);
    expect(await records(response)).toEqual([
      { $eve: "heartbeat" },
      {
        at,
        facts: [
          {
            data: {
              deliveryId: "delivery_1",
              parts: [{ kind: "text", text: "Alice asks." }],
              turnId: "turn_0",
            },
            scope: { turnId: "turn_0" },
            type: "delivery.consumed",
          },
        ],
      },
    ]);
  });

  it("keeps 409 for an empty stranded session whose run attributes do not report v27", async () => {
    const { session } = sessionOf([]);
    const stranded: Session = {
      ...session,
      getLineStream: (options) =>
        options?.follow === false
          ? session.getLineStream(options)
          : Promise.reject(new SessionStrandedError({ eveVersion: "0.0.1" }, "Reset it.")),
      async getStreamVersion() {
        return undefined;
      },
    };
    const response = await createSessionStreamResponse(
      new Request(`https://eve.test/eve/v1/session/${stranded.id}/stream`),
      stranded,
    );
    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toMatchObject({ code: "session_stranded" });
  });

  it("falls back to reading line 0 when getStreamVersion returns undefined or fails transiently", async () => {
    const { session, starts } = sessionOf([line("a"), line("b")]);
    const transient: Session = {
      ...session,
      async getStreamVersion() {
        throw new Error("Transient lookup error.");
      },
    };
    const response = await createSessionStreamResponse(
      new Request(
        `https://eve.test/eve/v1/session/${transient.id}/stream?follow=false&startIndex=1`,
      ),
      transient,
    );
    expect(response.status).toBe(200);
    expect(starts).toEqual([1, 0]);
    expect(await records(response)).toEqual([{ $eve: "heartbeat" }, line("b")]);
  });

  it("surfaces 404 when getStreamVersion reports a missing run", async () => {
    const { session, starts } = sessionOf([]);
    const missing = Object.assign(new Error("Run not found."), {
      name: "WorkflowRunNotFoundError",
    });
    const gone: Session = {
      ...session,
      async getStreamVersion() {
        throw missing;
      },
    };
    const response = await createSessionStreamResponse(
      new Request(`https://eve.test/eve/v1/session/${gone.id}/stream?startIndex=2`),
      gone,
    );
    expect(response.status).toBe(404);
    expect(starts).toEqual([2]);
  });

  it("reads tail and stream version once via getStreamTailInfo and forwards tailIndex to getLineStream", async () => {
    const { session, starts } = sessionOf([line("a"), line("b")], { open: true });
    let tailInfoLookups = 0;
    let versionLookups = 0;
    const receivedTailIndexes: (Promise<number> | undefined)[] = [];
    const combined: Session = {
      ...session,
      async getLineStream(options) {
        receivedTailIndexes.push(options?.tailIndex);
        return await session.getLineStream(options);
      },
      async getStreamTailInfo() {
        tailInfoLookups += 1;
        return { streamVersion: "27", tailIndex: 1 };
      },
      async getStreamVersion() {
        versionLookups += 1;
        return "27";
      },
    };
    const response = await createSessionStreamResponse(
      new Request(`https://eve.test/eve/v1/session/${combined.id}/stream?follow=false`),
      combined,
    );
    expect(response.status).toBe(200);
    expect(response.headers.get(EVE_STREAM_TAIL_INDEX_HEADER)).toBe("1");
    expect(tailInfoLookups).toBe(1);
    expect(versionLookups).toBe(0);
    expect(starts).toEqual([0]);
    expect(receivedTailIndexes).toHaveLength(1);
    await expect(receivedTailIndexes[0]).resolves.toBe(1);
    expect(await records(response)).toEqual([{ $eve: "heartbeat" }, line("a"), line("b")]);
  });

  it("reuses the single opened stream when peeking line 0 detects a v26 historical session", async () => {
    const v26 = (type: string, data: object) => ({
      data: { sequence: 0, turnId: "turn_0", ...data },
      meta: { at, deliveryIds: ["delivery_1"] },
      type,
    });
    const { follows, session, starts } = sessionOf([
      { data: {}, meta: { at }, type: "session.started" },
      v26("turn.started", {}),
      v26("message.received", { message: "Alice asks." }),
    ]);
    const response = await createSessionStreamResponse(
      new Request(`https://eve.test/eve/v1/session/${session.id}/stream?follow=false`),
      session,
    );
    expect(response.status).toBe(200);
    expect(starts).toEqual([0]);
    expect(follows).toEqual([false]);
    expect(await records(response)).toEqual([
      { $eve: "heartbeat" },
      {
        at,
        facts: [{ data: {}, type: "session.started" }],
      },
      {
        at,
        facts: [
          { data: { deliveryId: "delivery_1" }, type: "delivery.admitted" },
          {
            data: { cause: { deliveryId: "delivery_1" }, follows: null, turnId: "turn_0" },
            scope: { turnId: "turn_0" },
            type: "turn.started",
          },
        ],
      },
      {
        at,
        facts: [
          {
            data: {
              deliveryId: "delivery_1",
              parts: [{ kind: "text", text: "Alice asks." }],
              turnId: "turn_0",
            },
            scope: { turnId: "turn_0" },
            type: "delivery.consumed",
          },
        ],
      },
    ]);
  });

  it("serves translated history for a stranded v26 session followed with includeTailIndex=1 from line 0", async () => {
    const v26 = { data: {}, meta: { at }, type: "session.started" };
    const { session } = sessionOf([v26]);
    const stranded = {
      ...session,
      getLineStream: (options: { readonly follow?: boolean; readonly startIndex: number }) =>
        options.follow === false
          ? session.getLineStream(options)
          : Promise.reject(new SessionStrandedError({ eveVersion: "0.0.1" }, "Reset it.")),
      hasRunnableOwner: async () => false,
    } as Session;
    const response = await createSessionStreamResponse(
      new Request(`https://eve.test/eve/v1/session/${stranded.id}/stream?includeTailIndex=1`),
      stranded,
    );
    expect(response.status).toBe(200);
    expect((await records(response)).at(-1)).toEqual({ $eve: "stream.ended" });
  });

  it("returns 410 without unhandled rejections when getStreamTailInfo rejects with RunExpiredError for a remembered session", async () => {
    const { session } = sessionOf([]);
    rememberCurrentSession(session.id);
    const expired = Object.assign(new Error("Session history is no longer available."), {
      code: "run-expired",
      name: "RunExpiredError",
      status: 410,
    });
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);
    try {
      const response = await createSessionStreamResponse(
        new Request(
          `https://eve.test/eve/v1/session/${session.id}/stream?includeTailIndex=1&startIndex=1`,
        ),
        {
          ...session,
          getStreamTailInfo: () => Promise.reject(expired),
        } as Session,
      );
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(response.status).toBe(410);
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("returns 503 and cancels the reader when peeking line 0 on a bounded read times out", async () => {
    vi.useFakeTimers();
    let canceled = false;
    const { session } = sessionOf([line("a")]);
    const stalled: Session = {
      ...session,
      getLineStream: async () =>
        new ReadableStream<unknown>({
          cancel() {
            canceled = true;
          },
        }),
    };
    const response = createSessionStreamResponse(
      new Request(`https://eve.test/eve/v1/session/${stalled.id}/stream?follow=false`),
      stalled,
    );
    await vi.advanceTimersByTimeAsync(5_000);
    expect((await response).status).toBe(503);
    expect(canceled).toBe(true);
  });

  it("does not open a background line-0 version check when getStreamTailInfo fails transiently", async () => {
    const { session, starts } = sessionOf([line("a"), line("b")]);
    const response = await createSessionStreamResponse(
      new Request(`https://eve.test/eve/v1/session/${session.id}/stream?follow=false&startIndex=1`),
      {
        ...session,
        getStreamTailInfo: () => Promise.reject(new Error("Transient tail lookup failure.")),
      } as Session,
    );
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(response.status).toBe(503);
    expect(starts).toEqual([1]);
  });

  it("aborts an inline peek immediately when request.signal is already aborted", async () => {
    const { cancels, session } = sessionOf([line("a")]);
    const controller = new AbortController();
    controller.abort();
    const response = await createSessionStreamResponse(
      new Request(`https://eve.test/eve/v1/session/${session.id}/stream?follow=false`, {
        signal: controller.signal,
      }),
      session,
    );
    expect(response.status).toBe(503);
    expect(cancels).toEqual([0]);
  });
});
