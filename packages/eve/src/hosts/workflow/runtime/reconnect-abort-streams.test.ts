import { describe, expect, it, onTestFinished, vi } from "vitest";

import {
  cancelAbortReaders,
  dehydrateStepArguments,
  hydrateStepArguments,
} from "#compiled/@workflow/core/serialization.js";
import {
  closeWorkflowWorld,
  installWorkflowWorld,
} from "#hosts/workflow/runtime/install-workflow-world.js";

const ABORT_STREAM_NAME = Symbol.for("WORKFLOW_ABORT_STREAM_NAME");
const RUN_ID = "wrun_test_abort_reconnect";
const STREAM_NAME = "strm_01TESTABORTSTREAM0000000000_system_abort";

function framePacket(payload: Uint8Array): Uint8Array {
  const frame = new Uint8Array(4 + payload.byteLength);
  new DataView(frame.buffer).setUint32(0, payload.byteLength, false);
  frame.set(payload, 4);
  return frame;
}

async function createAbortPacket(reason: unknown): Promise<Uint8Array> {
  const payload = (await dehydrateStepArguments(
    { aborted: true, reason },
    RUN_ID,
    undefined,
  )) as Uint8Array;
  return framePacket(payload);
}

async function createSerializedStepSignal(streamName = STREAM_NAME): Promise<Uint8Array> {
  const controller = new AbortController();
  Object.defineProperty(controller.signal, ABORT_STREAM_NAME, { value: streamName });
  return (await dehydrateStepArguments(
    { signal: controller.signal },
    RUN_ID,
    undefined,
  )) as Uint8Array;
}

function createEmptyEofStream(leadingEmptyChunk = false): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(controller) {
      if (leadingEmptyChunk) controller.enqueue(new Uint8Array(0));
      controller.close();
    },
  });
}

function createErroredStream(error: Error): ReadableStream<Uint8Array> {
  return new ReadableStream({
    pull(controller) {
      controller.error(error);
    },
  });
}

function createChunkStream(
  chunks: readonly Uint8Array[],
  closeAfter = true,
): ReadableStream<Uint8Array> {
  let index = 0;
  return new ReadableStream({
    pull(controller) {
      if (index < chunks.length) {
        controller.enqueue(chunks[index++]!);
        return;
      }
      if (closeAfter) controller.close();
    },
  });
}

async function installMockStreamWorld(input: {
  readonly get: (
    runId: string,
    name: string,
    startIndex?: number,
  ) => Promise<ReadableStream<Uint8Array>>;
  readonly getInfo?: (
    runId: string,
    name: string,
  ) => Promise<{ readonly tailIndex: number; readonly done: boolean }>;
}) {
  const streams: Record<string, unknown> = { get: input.get };
  if (input.getInfo !== undefined) streams.getInfo = input.getInfo;
  await installWorkflowWorld({
    world: {
      close: async () => {},
      createQueueHandler: () => undefined,
      events: {},
      specVersion: 9,
      streams,
    },
  } as never);
  onTestFinished(() => closeWorkflowWorld());
}

function useFakeTimers(): void {
  vi.useFakeTimers();
  onTestFinished(() => {
    vi.useRealTimers();
  });
}

describe("abort stream reconnection", () => {
  it("reopens the abort stream after a clean EOF so a later cancel aborts the running step", async () => {
    useFakeTimers();

    let enqueueCancel: ((chunk: Uint8Array) => void) | undefined;
    let closeCancelStream: (() => void) | undefined;
    const get = vi.fn(async (_runId: string, _name: string, _startIndex?: number) => {
      if (get.mock.calls.length === 1) {
        return createEmptyEofStream(true);
      }
      return new ReadableStream<Uint8Array>({
        start(controller) {
          enqueueCancel = (chunk) => controller.enqueue(chunk);
          closeCancelStream = () => controller.close();
        },
      });
    });
    const getInfo = vi.fn(async () => ({ done: false, tailIndex: -1 }));
    await installMockStreamWorld({ get, getInfo });

    const ops: Promise<void>[] = [];
    const hydrated = (await hydrateStepArguments(
      await createSerializedStepSignal(),
      RUN_ID,
      undefined,
      ops,
    )) as { readonly signal: AbortSignal };
    onTestFinished(() => cancelAbortReaders(hydrated));

    await vi.advanceTimersByTimeAsync(25);
    expect(get).toHaveBeenCalledTimes(2);
    expect(get).toHaveBeenNthCalledWith(2, RUN_ID, STREAM_NAME, 0);
    expect(hydrated.signal.aborted).toBe(false);

    const packet = await createAbortPacket(new Error("user cancelled"));
    enqueueCancel!(packet);
    closeCancelStream!();
    await Promise.all(ops);

    expect(hydrated.signal.aborted).toBe(true);
    expect(hydrated.signal.reason).toBeInstanceOf(Error);
    expect((hydrated.signal.reason as Error).message).toBe("user cancelled");
  });

  it("backs off from 25 ms doubling to 1 s across transport errors and delivers a later cancel", async () => {
    useFakeTimers();

    const packet = await createAbortPacket("timed-out-then-cancelled");
    const callTimes: number[] = [];
    const get = vi.fn(async () => {
      callTimes.push(Date.now());
      if (callTimes.length === 1) {
        throw new Error("transient connect failure");
      }
      if (callTimes.length <= 7) {
        return createErroredStream(new Error("stream reset"));
      }
      return createChunkStream([packet]);
    });
    const getInfo = vi.fn(async () => ({ done: false, tailIndex: -1 }));
    await installMockStreamWorld({ get, getInfo });

    const ops: Promise<void>[] = [];
    const hydrated = (await hydrateStepArguments(
      await createSerializedStepSignal(),
      RUN_ID,
      undefined,
      ops,
    )) as { readonly signal: AbortSignal };
    onTestFinished(() => cancelAbortReaders(hydrated));

    await vi.advanceTimersByTimeAsync(25 + 50 + 100 + 200 + 400 + 800 + 1_000 + 10);
    await Promise.all(ops);

    expect(hydrated.signal.aborted).toBe(true);
    expect(hydrated.signal.reason).toBe("timed-out-then-cancelled");
    const intervals = callTimes.slice(1).map((time, index) => time - callTimes[index]!);
    expect(intervals).toEqual([25, 50, 100, 200, 400, 800, 1_000]);
  });

  it("discards a truncated frame on EOF and delivers the complete packet on reconnect", async () => {
    useFakeTimers();

    const packet = await createAbortPacket("partial-frame-recovery");
    const get = vi.fn(async () => {
      if (get.mock.calls.length === 1) {
        return createChunkStream([packet.slice(0, 6)]);
      }
      return createChunkStream([packet.slice(0, 2), packet.slice(2)]);
    });
    const getInfo = vi.fn(async () => ({ done: true, tailIndex: 0 }));
    await installMockStreamWorld({ get, getInfo });

    const ops: Promise<void>[] = [];
    const hydrated = (await hydrateStepArguments(
      await createSerializedStepSignal(),
      RUN_ID,
      undefined,
      ops,
    )) as { readonly signal: AbortSignal };
    onTestFinished(() => cancelAbortReaders(hydrated));

    await vi.advanceTimersByTimeAsync(25);
    await Promise.all(ops);

    expect(get).toHaveBeenCalledTimes(2);
    expect(hydrated.signal.aborted).toBe(true);
    expect(hydrated.signal.reason).toBe("partial-frame-recovery");
  });

  it("stops reconnecting when streams.getInfo reports the stream done with nothing in it", async () => {
    useFakeTimers();

    const get = vi.fn(async () => createEmptyEofStream());
    const getInfo = vi.fn(async () => ({ done: true, tailIndex: -1 }));
    await installMockStreamWorld({ get, getInfo });

    const ops: Promise<void>[] = [];
    const hydrated = (await hydrateStepArguments(
      await createSerializedStepSignal(),
      RUN_ID,
      undefined,
      ops,
    )) as { readonly signal: AbortSignal };
    onTestFinished(() => cancelAbortReaders(hydrated));

    await vi.advanceTimersByTimeAsync(5_000);
    await Promise.all(ops);

    expect(get).toHaveBeenCalledTimes(1);
    expect(getInfo).toHaveBeenCalledTimes(1);
    expect(hydrated.signal.aborted).toBe(false);
  });

  it("stops reconnecting on a terminal expired-stream error", async () => {
    useFakeTimers();

    const expired = Object.assign(new Error("Stream expired"), {
      name: "StreamExpiredError",
      status: 410,
    });
    const get = vi.fn(async () => {
      throw expired;
    });
    const getInfo = vi.fn(async () => ({ done: false, tailIndex: -1 }));
    await installMockStreamWorld({ get, getInfo });

    const ops: Promise<void>[] = [];
    const hydrated = (await hydrateStepArguments(
      await createSerializedStepSignal(),
      RUN_ID,
      undefined,
      ops,
    )) as { readonly signal: AbortSignal };
    onTestFinished(() => cancelAbortReaders(hydrated));

    await vi.advanceTimersByTimeAsync(5_000);
    await Promise.all(ops);

    expect(get).toHaveBeenCalledTimes(1);
    expect(hydrated.signal.aborted).toBe(false);
  });

  it("stops reconnecting and cancels the active reader when the step finishes", async () => {
    useFakeTimers();

    let innerCancelled = false;
    const get = vi.fn(async () => {
      if (get.mock.calls.length === 1) {
        return createEmptyEofStream();
      }
      return new ReadableStream<Uint8Array>({
        cancel() {
          innerCancelled = true;
        },
      });
    });
    const getInfo = vi.fn(async () => ({ done: false, tailIndex: -1 }));
    await installMockStreamWorld({ get, getInfo });

    const ops: Promise<void>[] = [];
    const hydrated = (await hydrateStepArguments(
      await createSerializedStepSignal(),
      RUN_ID,
      undefined,
      ops,
    )) as { readonly signal: AbortSignal };

    await vi.advanceTimersByTimeAsync(25);
    expect(get).toHaveBeenCalledTimes(2);

    cancelAbortReaders(hydrated);
    await Promise.all(ops);
    await vi.advanceTimersByTimeAsync(5_000);

    expect(innerCancelled).toBe(true);
    expect(get).toHaveBeenCalledTimes(2);
    expect(hydrated.signal.aborted).toBe(false);
  });

  it("cancels pending backoff sleep immediately when the step finishes before reconnect", async () => {
    useFakeTimers();

    const get = vi.fn(async () => createEmptyEofStream());
    const getInfo = vi.fn(async () => ({ done: false, tailIndex: -1 }));
    await installMockStreamWorld({ get, getInfo });

    const ops: Promise<void>[] = [];
    const hydrated = (await hydrateStepArguments(
      await createSerializedStepSignal(),
      RUN_ID,
      undefined,
      ops,
    )) as { readonly signal: AbortSignal };

    await vi.advanceTimersByTimeAsync(10);
    expect(get).toHaveBeenCalledTimes(1);

    cancelAbortReaders(hydrated);
    await Promise.all(ops);
    await vi.advanceTimersByTimeAsync(5_000);

    expect(get).toHaveBeenCalledTimes(1);
    expect(hydrated.signal.aborted).toBe(false);
  });

  it("resets backoff after a long-lived stream session and retries across transient getInfo failures", async () => {
    useFakeTimers();

    const packet = await createAbortPacket("after-long-session");
    const callTimes: number[] = [];
    let closeLongStream: (() => void) | undefined;
    const get = vi.fn(async () => {
      callTimes.push(Date.now());
      const call = callTimes.length;
      if (call === 1 || call === 2) {
        return createEmptyEofStream();
      }
      if (call === 3) {
        return new ReadableStream<Uint8Array>({
          start(controller) {
            closeLongStream = () => controller.close();
          },
        });
      }
      return createChunkStream([packet]);
    });
    const getInfo = vi.fn(async () => {
      throw new Error("temporary metadata outage");
    });
    await installMockStreamWorld({ get, getInfo });

    const ops: Promise<void>[] = [];
    const hydrated = (await hydrateStepArguments(
      await createSerializedStepSignal(),
      RUN_ID,
      undefined,
      ops,
    )) as { readonly signal: AbortSignal };
    onTestFinished(() => cancelAbortReaders(hydrated));

    await vi.advanceTimersByTimeAsync(25 + 50);
    expect(get).toHaveBeenCalledTimes(3);

    await vi.advanceTimersByTimeAsync(120_000);
    closeLongStream!();
    await vi.advanceTimersByTimeAsync(25);
    await Promise.all(ops);

    expect(hydrated.signal.aborted).toBe(true);
    expect(hydrated.signal.reason).toBe("after-long-session");
    expect(callTimes[1]! - callTimes[0]!).toBe(25);
    expect(callTimes[2]! - callTimes[1]!).toBe(50);
    expect(callTimes[3]! - (callTimes[2]! + 120_000)).toBe(25);
  });

  it("stops after 50 consecutive short sessions on an unwritten stream and closes it", async () => {
    useFakeTimers();

    const get = vi.fn(async () => createEmptyEofStream());
    const getInfo = vi.fn(async () => ({ done: false, tailIndex: -1 }));
    await installMockStreamWorld({ get, getInfo });

    const ops: Promise<void>[] = [];
    const hydrated = (await hydrateStepArguments(
      await createSerializedStepSignal(),
      RUN_ID,
      undefined,
      ops,
    )) as { readonly signal: AbortSignal };
    onTestFinished(() => cancelAbortReaders(hydrated));

    await vi.advanceTimersByTimeAsync(60_000);
    const callsAtCap = get.mock.calls.length;
    expect(callsAtCap).toBe(51);

    await vi.advanceTimersByTimeAsync(600_000);
    await Promise.all(ops);
    expect(get).toHaveBeenCalledTimes(callsAtCap);
    expect(hydrated.signal.aborted).toBe(false);
  });

  it("resets the consecutive cap after a long session so a late cancel still arrives", async () => {
    useFakeTimers();

    const packet = await createAbortPacket("after-many-reconnects");
    const get = vi.fn(async () => {
      const call = get.mock.calls.length;
      if (call === 41) {
        return new ReadableStream<Uint8Array>({
          start(controller) {
            setTimeout(() => controller.close(), 1_500);
          },
        });
      }
      return call === 82 ? createChunkStream([packet]) : createEmptyEofStream();
    });
    const getInfo = vi.fn(async () => ({ done: false, tailIndex: -1 }));
    await installMockStreamWorld({ get, getInfo });

    const ops: Promise<void>[] = [];
    const hydrated = (await hydrateStepArguments(
      await createSerializedStepSignal(),
      RUN_ID,
      undefined,
      ops,
    )) as { readonly signal: AbortSignal };
    onTestFinished(() => cancelAbortReaders(hydrated));

    await vi.advanceTimersByTimeAsync(120_000);
    await Promise.all(ops);

    expect(get).toHaveBeenCalledTimes(82);
    expect(hydrated.signal.aborted).toBe(true);
    expect(hydrated.signal.reason).toBe("after-many-reconnects");
  });

  it("stops after 1000 total reconnects even when every session is long", async () => {
    useFakeTimers();

    const get = vi.fn(
      async () =>
        new ReadableStream<Uint8Array>({
          start(controller) {
            setTimeout(() => controller.close(), 1_100);
          },
        }),
    );
    const getInfo = vi.fn(async () => ({ done: false, tailIndex: -1 }));
    await installMockStreamWorld({ get, getInfo });

    const ops: Promise<void>[] = [];
    const hydrated = (await hydrateStepArguments(
      await createSerializedStepSignal(),
      RUN_ID,
      undefined,
      ops,
    )) as { readonly signal: AbortSignal };
    onTestFinished(() => cancelAbortReaders(hydrated));

    await vi.advanceTimersByTimeAsync(2_000_000);
    await Promise.all(ops);

    expect(get).toHaveBeenCalledTimes(1_001);
    expect(hydrated.signal.aborted).toBe(false);
  });

  it("passes legacy unframed abort packets through across chunks", async () => {
    const legacyPayload = (await dehydrateStepArguments(
      { aborted: true, reason: "legacy-abort" },
      RUN_ID,
      undefined,
    )) as Uint8Array;
    const get = vi.fn(async () =>
      createChunkStream([legacyPayload.slice(0, 6), legacyPayload.slice(6)]),
    );
    const getInfo = vi.fn(async () => ({ done: true, tailIndex: 0 }));
    await installMockStreamWorld({ get, getInfo });

    const ops: Promise<void>[] = [];
    const hydrated = (await hydrateStepArguments(
      await createSerializedStepSignal(),
      RUN_ID,
      undefined,
      ops,
    )) as { readonly signal: AbortSignal };
    onTestFinished(() => cancelAbortReaders(hydrated));

    await Promise.all(ops);

    expect(get).toHaveBeenCalledTimes(1);
    expect(hydrated.signal.aborted).toBe(true);
    expect(hydrated.signal.reason).toBe("legacy-abort");
  });

  it("leaves non-abort streams untouched", async () => {
    const inner = createEmptyEofStream();
    const get = vi.fn(async () => inner);
    const getInfo = vi.fn(async () => ({ done: false, tailIndex: -1 }));
    await installMockStreamWorld({ get, getInfo });

    const { getWorld } = await import("#hosts/workflow/runtime/runtime.js");
    const result = await (await getWorld()).streams.get(RUN_ID, "session-events", 0);

    expect(result).toBe(inner);
    expect(getInfo).not.toHaveBeenCalled();
  });
});
