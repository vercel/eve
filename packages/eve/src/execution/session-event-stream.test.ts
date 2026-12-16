import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { installWorkflowHost } from "#hosts/workflow/host/host.js";

import { v26LineStream } from "#backcompat/v26/history.js";
import { KITCHEN_SINK } from "#backcompat/v26/history.fixtures.js";
import { SessionStrandedError } from "#shared/session-stranded-error.js";
import {
  HookNotFoundError,
  RunExpiredError,
  WorkflowRunNotFoundError,
} from "#compiled/@workflow/errors/index.js";
import { EVE_VERSION_ATTRIBUTE } from "#execution/eve-workflow-attributes.js";
import {
  readSessionEventStream,
  readSessionRecordHistory,
  readSessionStreamTailInfo,
} from "#execution/session-event-stream.js";
import { createWorkflowRuntime } from "#hosts/workflow/runtime/workflow-runtime.js";
import type { RuntimeCompiledArtifactsSource } from "#runtime/compiled-artifacts-source.js";
import type { StoredLine } from "#protocol/session-events/envelope.js";
import type { SessionStreamEvent } from "#protocol/session-event.js";
import { sessions } from "#public/server/index.js";

const getHookByTokenMock = vi.fn();
const getRunMock = vi.fn();
const getRunMetadataMock = vi.fn();
vi.mock("#compiled/@workflow/core/runtime.js", () => ({
  getHookByToken: (...args: unknown[]) => getHookByTokenMock(...args),
  getRun: (...args: unknown[]) => getRunMock(...args),
  getWorld: async () => ({ runs: { get: getRunMetadataMock } }),
}));

installWorkflowHost();

const encoder = new TextEncoder();

function storedLines(count: number): StoredLine[] {
  return Array.from({ length: count }, (_, index) => ({
    at: "2026-10-15T00:00:00.000Z",
    facts:
      index === 0
        ? [
            {
              type: "session.started",
              data: { runtime: { agentId: "reader", agentName: "reader", eveVersion: "test" } },
            },
          ]
        : [
            {
              type: "delivery.admitted",
              data: { deliveryId: `delivery_${index}`, source: { channel: "http" } },
            },
          ],
  }));
}

function mockSessionStream(stored: readonly unknown[], options: { open?: boolean } = {}) {
  const startIndexes: Array<number | undefined> = [];
  const cancelled: Array<number | undefined> = [];
  getRunMock.mockImplementation(() => ({
    getReadable(readOptions?: { startIndex?: number }) {
      const startIndex = readOptions?.startIndex;
      const readable = new ReadableStream<Uint8Array>({
        start(controller) {
          if (startIndex === undefined) return;
          startIndexes.push(startIndex);
          for (const line of stored.slice(startIndex)) {
            controller.enqueue(encoder.encode(`${JSON.stringify(line)}\n`));
          }
          if (!options.open) controller.close();
        },
        cancel() {
          cancelled.push(startIndex);
        },
      });
      return Object.assign(readable, { getTailIndex: async () => stored.length - 1 });
    },
  }));
  return { cancelled, startIndexes };
}

async function collect(iterable: AsyncIterable<SessionStreamEvent>) {
  const events: SessionStreamEvent[] = [];
  for await (const event of iterable) events.push(event);
  return events;
}

beforeEach(() => {
  getHookByTokenMock.mockRejectedValue(new HookNotFoundError("session"));
  getRunMetadataMock.mockResolvedValue({ status: "running" });
});
afterEach(() => {
  getHookByTokenMock.mockReset();
  getRunMock.mockReset();
  getRunMetadataMock.mockReset();
});

describe("readSessionEventStream", () => {
  it("translates v26 replies after a resume cursor at their original stored positions", async () => {
    const current = storedLines(2)[1]!;
    mockSessionStream([...KITCHEN_SINK.slice(0, 8), current]);

    const events = await collect(readSessionEventStream("wrun_legacy", 5));
    expect(events[0]).toMatchObject({
      type: "content.completed",
      data: { kind: "text", value: "Echo: hello there" },
      meta: { position: { line: 5 } },
    });
    expect(events.at(-1)).toMatchObject({
      type: "delivery.admitted",
      data: { deliveryId: "delivery_1" },
      meta: { position: { line: 8 } },
    });
  });
});

describe("sessions.attach().stream()", () => {
  it("rejects expired history even when stored chunks remain", async () => {
    const stream = mockSessionStream(storedLines(2));
    const expiredAt = new Date("2020-01-01T00:00:00.000Z");
    getRunMetadataMock.mockResolvedValue({ status: "completed", expiredAt });

    for (const options of [{ follow: false }, undefined] as const) {
      const read = collect(sessions.attach("wrun_1").stream(options));
      await expect(read).rejects.toBeInstanceOf(RunExpiredError);
      await expect(read).rejects.toMatchObject({
        runId: "wrun_1",
        runStatus: "completed",
        expiredAt,
      });
    }
    expect(stream.startIndexes).toEqual([]);
  });

  it("rejects a following read of a stranded session lazily before opening its stream, while follow: false reads history", async () => {
    const stream = mockSessionStream(storedLines(2), { open: true });
    getHookByTokenMock.mockResolvedValue({ runId: "wrun_stranded" });
    getRunMetadataMock.mockResolvedValue({
      attributes: { [EVE_VERSION_ATTRIBUTE]: "0.0.1" },
      status: "running",
    });

    const handle = sessions.attach("wrun_stranded");
    const following = handle.stream({ signal: AbortSignal.timeout(1_000) });
    expect(getHookByTokenMock).not.toHaveBeenCalled();
    expect(getRunMetadataMock).not.toHaveBeenCalled();
    expect(stream.startIndexes).toEqual([]);

    const error = await collect(following).catch((caught: unknown) => caught);
    expect(SessionStrandedError.is(error)).toBe(true);
    expect((error as SessionStrandedError).owner).toEqual({ eveVersion: "0.0.1" });
    expect(stream.startIndexes).toEqual([]);

    const hookLookups = getHookByTokenMock.mock.calls.length;
    const history = await collect(handle.stream({ follow: false }));
    expect(history.map((event) => event.type)).toEqual(["session.started", "delivery.admitted"]);
    expect(getHookByTokenMock).toHaveBeenCalledTimes(hookLookups);
  });

  it("rejects a following read of an unknown session before opening its stream", async () => {
    const stream = mockSessionStream(storedLines(2), { open: true });
    getRunMetadataMock.mockRejectedValue(new WorkflowRunNotFoundError("wrun_missing"));

    await expect(
      collect(sessions.attach("wrun_missing").stream({ signal: AbortSignal.timeout(1_000) })),
    ).rejects.toBeInstanceOf(WorkflowRunNotFoundError);
    expect(stream.startIndexes).toEqual([]);
  });

  it("keeps history readable until its retention deadline", async () => {
    mockSessionStream(storedLines(2));
    getRunMetadataMock.mockResolvedValue({
      status: "completed",
      expiredAt: new Date("2100-01-01T00:00:00.000Z"),
    });

    const events = await collect(sessions.attach("wrun_1").stream({ follow: false }));
    expect(events.map((event) => event.type)).toEqual(["session.started", "delivery.admitted"]);
  });

  it("ends a bounded read at the observed tail, even while the underlying stream stays open", async () => {
    const stream = mockSessionStream(storedLines(3), { open: true });
    const events = await collect(
      sessions.attach("wrun_1").stream({ startIndex: 1, follow: false }),
    );

    expect(events.map((event) => event.meta.position.line)).toEqual([1, 2]);
    expect(stream.startIndexes).toEqual([1]);
    expect(stream.cancelled).toContain(1);
  });

  it("resolves a tail-relative start against stored line positions", async () => {
    const stream = mockSessionStream(storedLines(5));
    const events = await collect(sessions.attach("wrun_1").stream({ startIndex: -2 }));

    expect(events.map((event) => event.meta.position.line)).toEqual([3, 4]);
    expect(stream.startIndexes).toEqual([3]);
  });

  it("does not open a bounded read beyond the tail", async () => {
    const stream = mockSessionStream(storedLines(2));
    await expect(
      collect(sessions.attach("wrun_1").stream({ startIndex: 2, follow: false })),
    ).resolves.toEqual([]);
    expect(stream.startIndexes).toEqual([]);
  });

  it("cancels a following read when its signal aborts", async () => {
    const stream = mockSessionStream(storedLines(2), { open: true });
    const abort = new AbortController();
    const events: SessionStreamEvent[] = [];
    for await (const event of sessions.attach("wrun_1").stream({ signal: abort.signal })) {
      events.push(event);
      if (events.length === 2) abort.abort();
    }
    expect(events.map((event) => event.meta.position.line)).toEqual([0, 1]);
    expect(stream.cancelled).toContain(0);
  });

  it("does not open the stream when aborted during the bounded tail lookup", async () => {
    const startIndexes: Array<number | undefined> = [];
    let resolveTail!: (tailIndex: number) => void;
    const tailRequested = new Promise<void>((resolve) => {
      getRunMock.mockImplementation(() => ({
        getReadable(readOptions?: { startIndex?: number }) {
          const startIndex = readOptions?.startIndex;
          const readable = new ReadableStream<Uint8Array>({
            start(controller) {
              if (startIndex === undefined) return;
              startIndexes.push(startIndex);
              controller.close();
            },
          });
          return Object.assign(readable, {
            getTailIndex: () => {
              resolve();
              return new Promise<number>((done) => {
                resolveTail = done;
              });
            },
          });
        },
      }));
    });
    const abort = new AbortController();
    const reading = collect(
      sessions.attach("wrun_1").stream({ follow: false, signal: abort.signal }),
    );
    await tailRequested;
    abort.abort();
    resolveTail(1);
    await expect(reading).resolves.toEqual([]);
    expect(startIndexes).toEqual([]);
  });

  it("synthesizes session.ended when a failed run never recorded one, even while its stream stays open", async () => {
    mockSessionStream(storedLines(2), { open: true });
    const completedAt = new Date("2026-10-16T00:00:00.000Z");
    getRunMetadataMock.mockResolvedValue({ status: "failed", completedAt });

    for (const options of [{ follow: false }, { follow: true }] as const) {
      const events = await collect(sessions.attach("wrun_bricked").stream(options));
      expect(events.map((event) => event.type)).toEqual([
        "session.started",
        "delivery.admitted",
        "session.ended",
      ]);
      expect(events.at(-1)).toMatchObject({
        type: "session.ended",
        data: {
          outcome: "failed",
          error: { code: "SESSION_STREAM_UNAVAILABLE" },
        },
        meta: {
          at: completedAt.toISOString(),
          position: { index: 0, line: 2 },
        },
      });
    }

    const tailOnly = await collect(
      sessions.attach("wrun_bricked").stream({ follow: false, startIndex: -1 }),
    );
    expect(tailOnly.map((event) => event.type)).toEqual(["session.ended"]);
    expect(tailOnly[0]?.meta.position.line).toBe(2);

    const pastTail = await collect(
      sessions.attach("wrun_bricked").stream({ follow: false, startIndex: 3 }),
    );
    expect(pastTail).toEqual([]);
  });

  it("does not synthesize session.ended for a cancelled run", async () => {
    mockSessionStream(storedLines(1), { open: true });
    getRunMetadataMock.mockResolvedValue({ status: "cancelled" });

    const events = await collect(sessions.attach("wrun_cancelled").stream({ follow: false }));
    expect(events.map((event) => event.type)).toEqual(["session.started"]);
  });

  it("does not duplicate session.ended when a failed run already recorded one", async () => {
    const recordedEnd: StoredLine = {
      at: "2026-10-15T00:01:00.000Z",
      facts: [{ type: "session.ended", data: { outcome: "completed" } }],
    };
    mockSessionStream([...storedLines(2), recordedEnd], { open: true });
    getRunMetadataMock.mockResolvedValue({ status: "failed" });

    const events = await collect(
      sessions.attach("wrun_ended_then_failed").stream({ follow: true }),
    );
    expect(events.map((event) => event.type)).toEqual([
      "session.started",
      "delivery.admitted",
      "session.ended",
    ]);
    expect(events.at(-1)).toMatchObject({
      type: "session.ended",
      data: { outcome: "completed" },
    });
  });

  it("does not duplicate terminal events on a v26 stream ending in session.failed", async () => {
    const v26Failed = {
      type: "session.failed",
      timestamp: "2026-10-15T00:01:00.000Z",
      error: { message: "Session stranded." },
    };
    mockSessionStream([KITCHEN_SINK[0], v26Failed], { open: true });
    getRunMetadataMock.mockResolvedValue({ status: "failed" });

    const tailInfo = await readSessionStreamTailInfo("wrun_v26_failed");
    expect(tailInfo.tailIndex).toBe(1);

    const translated: unknown[] = [];
    for await (const line of v26LineStream(
      readSessionRecordHistory("wrun_v26_failed", 0, tailInfo.tailIndex),
      0,
    )) {
      translated.push(line);
    }
    expect(translated).toHaveLength(2);
    expect(translated.at(-1)).toMatchObject({
      facts: [{ type: "session.ended", data: { outcome: "failed" } }],
    });
  });

  it("exposes synthetic session.ended on HTTP line streams and tail info", async () => {
    mockSessionStream(storedLines(2), { open: true });
    const completedAt = new Date("2026-10-16T00:00:00.000Z");
    getRunMetadataMock.mockResolvedValue({ status: "failed", completedAt });

    const expectedSynthetic = {
      at: completedAt.toISOString(),
      facts: [
        {
          type: "session.ended",
          data: { outcome: "failed", error: { code: "SESSION_STREAM_UNAVAILABLE" } },
        },
      ],
    };
    const tailInfo = await readSessionStreamTailInfo("wrun_http_bricked");
    expect(tailInfo.tailIndex).toBe(2);

    const historyLines: unknown[] = [];
    for await (const record of readSessionRecordHistory(
      "wrun_http_bricked",
      0,
      tailInfo.tailIndex,
    )) {
      historyLines.push(record);
    }
    expect(historyLines).toHaveLength(3);
    expect(historyLines.at(-1)).toMatchObject(expectedSynthetic);

    const runtime = createWorkflowRuntime({
      compiledArtifactsSource: {} as RuntimeCompiledArtifactsSource,
    });
    const liveLines: unknown[] = [];
    for await (const record of await runtime.getLineStream("wrun_http_bricked", {
      follow: true,
      startIndex: 0,
    })) {
      liveLines.push(record);
    }
    expect(liveLines).toHaveLength(3);
    expect(liveLines.at(-1)).toMatchObject(expectedSynthetic);
  });

  it("wakes an idle following reader when a running session later fails without closing its stream", async () => {
    vi.useFakeTimers();
    try {
      mockSessionStream(storedLines(1), { open: true });
      let status: "running" | "failed" = "running";
      getRunMetadataMock.mockImplementation(async () => ({ status }));

      const collecting = collect(sessions.attach("wrun_live_to_fail").stream({ follow: true }));
      await vi.advanceTimersByTimeAsync(100);
      status = "failed";
      await vi.advanceTimersByTimeAsync(1_100);

      const events = await collecting;
      expect(events.map((event) => event.type)).toEqual(["session.started", "session.ended"]);
      expect(events.at(-1)).toMatchObject({
        type: "session.ended",
        data: { outcome: "failed", error: { code: "SESSION_STREAM_UNAVAILABLE" } },
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("finishes cleanly when the final stored chunk arrives before the terminal lookup resolves", async () => {
    let releaseRun!: (run: { readonly status: string }) => void;
    let firstLookup = true;
    getRunMetadataMock.mockImplementation(() => {
      if (firstLookup) {
        firstLookup = false;
        return new Promise((resolve) => {
          releaseRun = resolve;
        });
      }
      return Promise.resolve({ status: "failed" });
    });

    const lines = storedLines(1);
    let streamCalls = 0;
    getRunMock.mockImplementation(() => ({
      getReadable(readOptions?: { startIndex?: number }) {
        const startIndex = readOptions?.startIndex;
        const call = ++streamCalls;
        const readable = new ReadableStream<Uint8Array>({
          start(controller) {
            if (startIndex === undefined) return;
            if (call === 1) {
              setTimeout(() => {
                controller.enqueue(encoder.encode(`${JSON.stringify(lines[0])}\n`));
              }, 10);
              return;
            }
            for (const line of lines.slice(startIndex)) {
              controller.enqueue(encoder.encode(`${JSON.stringify(line)}\n`));
            }
            controller.close();
          },
        });
        return Object.assign(readable, { getTailIndex: async () => lines.length - 1 });
      },
    }));

    const collecting = collect(readSessionEventStream("wrun_slow_lookup", 0));
    await new Promise((resolve) => setTimeout(resolve, 30));
    releaseRun({ status: "failed" });

    const events = await collecting;
    expect(events.map((event) => event.type)).toEqual(["session.started", "session.ended"]);
    expect(events.at(-1)).toMatchObject({
      type: "session.ended",
      data: { outcome: "failed", error: { code: "SESSION_STREAM_UNAVAILABLE" } },
    });
  });
});
