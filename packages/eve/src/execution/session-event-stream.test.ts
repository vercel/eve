import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { installWorkflowHost } from "#hosts/workflow/runtime/workflow-runtime.js";

import { KITCHEN_SINK } from "#testing/v26-history.fixtures.js";
import { SessionStrandedError } from "#shared/session-stranded-error.js";
import { HookNotFoundError, RunExpiredError, WorkflowRunNotFoundError } from "@workflow/errors";
import { EVE_VERSION_ATTRIBUTE } from "#execution/eve-workflow-attributes.js";
import { readSessionActiveTurn, readSessionEventStream } from "#execution/session-event-stream.js";
import type { StoredLine } from "#protocol/session-events/envelope.js";
import type { SessionStreamEvent } from "#protocol/session-event.js";
import { sessions } from "#public/server/index.js";

const getHookByTokenMock = vi.fn();
const getRunMock = vi.fn();
const getRunMetadataMock = vi.fn();
vi.mock("@workflow/core/runtime", () => ({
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

  it.each(["completed", "failed", "cancelled"] as const)(
    "ends a following read at the tail when a %s run leaves its stream open",
    async (status) => {
      mockSessionStream(storedLines(2), { open: true });
      getRunMetadataMock.mockResolvedValue({ status });

      const signal = AbortSignal.timeout(500);
      const events = await collect(sessions.attach(`wrun_${status}`).stream({ signal }));
      expect(signal.aborted).toBe(false);
      expect(events.map((event) => event.type)).toEqual(["session.started", "delivery.admitted"]);
    },
  );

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
});

function v26Record(type: string, data: Record<string, unknown>, index: number) {
  return {
    data,
    meta: { at: `2026-10-22T21:36:${String(index % 60).padStart(2, "0")}.000Z` },
    type,
  };
}

function v26PriorTurns(turnCount: number): unknown[] {
  const records: unknown[] = [
    v26Record(
      "session.started",
      { runtime: { agentId: "legacy", agentName: "legacy", eveVersion: "0.82.0" } },
      0,
    ),
  ];
  for (let i = 0; i < turnCount; i += 1) {
    const turnId = `turn_old_${i}`;
    records.push(
      v26Record("turn.started", { sequence: i, turnId }, records.length),
      v26Record(
        "step.started",
        { modelId: "mock", sequence: i, stepIndex: 0, turnId },
        records.length,
      ),
      v26Record(
        "step.completed",
        { finishReason: "stop", sequence: i, stepIndex: 0, turnId },
        records.length,
      ),
      v26Record("turn.completed", { sequence: i, turnId }, records.length),
    );
  }
  return records;
}

describe("readSessionActiveTurn bounded v26 tail", () => {
  it("never reads from index 0 and recovers an active v26 turn starting within the expanded 512-line window", async () => {
    const records = v26PriorTurns(180);
    const activeTurnId = "turn_active_mid";
    records.push(
      v26Record("turn.started", { sequence: 180, turnId: activeTurnId }, records.length),
      v26Record(
        "message.received",
        {
          message: "continue",
          parts: [{ text: "continue", type: "text" }],
          sequence: 180,
          turnId: activeTurnId,
        },
        records.length,
      ),
    );
    for (let step = 0; step < 90; step += 1) {
      records.push(
        v26Record(
          "step.started",
          { modelId: "mock", sequence: 180, stepIndex: step, turnId: activeTurnId },
          records.length,
        ),
      );
    }

    const stream = mockSessionStream(records, { open: true });
    const snapshot = await readSessionActiveTurn("wrun_v26_expanded");

    expect(snapshot).toMatchObject({ status: "running", turnId: activeTurnId });
    expect(snapshot.truncated).toBeUndefined();
    expect(stream.startIndexes.length).toBeGreaterThanOrEqual(2);
    expect(stream.startIndexes.every((idx) => typeof idx === "number" && idx > 0)).toBe(true);
  });

  it("never reads from index 0 and reports truncated running for a single v26 turn exceeding 512 records", async () => {
    const records = v26PriorTurns(40);
    const longTurnId = "turn_very_long";
    records.push(v26Record("turn.started", { sequence: 40, turnId: longTurnId }, records.length));
    for (let step = 0; step < 560; step += 1) {
      records.push(
        v26Record(
          "step.started",
          { modelId: "mock", sequence: 40, stepIndex: step, turnId: longTurnId },
          records.length,
        ),
      );
    }

    const stream = mockSessionStream(records, { open: true });
    const snapshot = await readSessionActiveTurn("wrun_v26_truncated");

    expect(snapshot).toEqual({
      status: "running",
      truncated: true,
      turnId: longTurnId,
    });
    expect(stream.startIndexes.length).toBeGreaterThanOrEqual(2);
    expect(stream.startIndexes.every((idx) => typeof idx === "number" && idx > 0)).toBe(true);
  });

  it("never reads from index 0 and returns idle when the last v26 turn ended with turn.completed past the 64-line tail", async () => {
    const records = v26PriorTurns(180);
    const completedTurnId = "turn_done_long";
    records.push(
      v26Record("turn.started", { sequence: 180, turnId: completedTurnId }, records.length),
    );
    for (let step = 0; step < 90; step += 1) {
      records.push(
        v26Record(
          "step.started",
          { modelId: "mock", sequence: 180, stepIndex: step, turnId: completedTurnId },
          records.length,
        ),
      );
    }
    records.push(
      v26Record("turn.completed", { sequence: 180, turnId: completedTurnId }, records.length),
    );

    const stream = mockSessionStream(records, { open: true });
    const snapshot = await readSessionActiveTurn("wrun_v26_idle");

    expect(snapshot).toEqual({ status: "idle" });
    expect(stream.startIndexes.length).toBeGreaterThanOrEqual(1);
    expect(stream.startIndexes.every((idx) => typeof idx === "number" && idx > 0)).toBe(true);
  });
});
