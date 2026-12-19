import { describe, expect, it } from "vitest";

import { ContextContainer, contextStorage } from "#context/container.js";
import { ParentSessionKey, SessionIdKey } from "#context/keys.js";
import {
  createResponseByteBudget,
  readBoundedResponse,
  ResponseReadTimeoutError,
  ResponseTooLargeError,
} from "#execution/public-destination.js";

interface ControlledStream {
  readonly cancelled: () => boolean;
  readonly close: () => void;
  readonly push: (chunk: Uint8Array) => void;
  readonly response: Response;
}

function createControlledResponse(headers?: Readonly<Record<string, string>>): ControlledStream {
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  let wasCancelled = false;
  const stream = new ReadableStream<Uint8Array>({
    cancel() {
      wasCancelled = true;
    },
    start(ctrl) {
      controller = ctrl;
    },
  });
  return {
    cancelled: () => wasCancelled,
    close: () => controller.close(),
    push: (chunk) => controller.enqueue(chunk),
    response: new Response(stream, { headers, status: 200 }),
  };
}

function bytesOf(length: number, fill = 65): Uint8Array {
  return new Uint8Array(length).fill(fill);
}

function flushMicrotasks(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 10));
}

describe("createResponseByteBudget", () => {
  it("isolates a scope that stalls its own budget so unrelated sessions still succeed", async () => {
    const budget = createResponseByteBudget({
      idleTimeoutMs: 5_000,
      maxGlobalBytes: 100,
      maxScopeBytes: 40,
      maxWaitMs: 30,
    });

    const ctxA = new ContextContainer();
    ctxA.set(SessionIdKey, "session-a");
    const ctxB = new ContextContainer();
    ctxB.set(SessionIdKey, "session-b");

    const stalledA1 = createControlledResponse();
    const stalledA2 = createControlledResponse();
    const overflowA3 = createControlledResponse();

    const readA1 = contextStorage.run(ctxA, () => budget.readResponse(stalledA1.response, 20));
    const readA2 = contextStorage.run(ctxA, () => budget.readResponse(stalledA2.response, 20));

    stalledA1.push(bytesOf(20));
    stalledA2.push(bytesOf(20));
    await flushMicrotasks();

    expect(budget.snapshot().globalBytes).toBe(40);
    expect(budget.snapshot().scopeBytes.get("session:session-a")).toBe(40);

    const readA3 = contextStorage.run(ctxA, () => budget.readResponse(overflowA3.response, 30));
    overflowA3.push(bytesOf(10));
    await expect(readA3).rejects.toThrow(ResponseTooLargeError);
    expect(overflowA3.cancelled()).toBe(true);

    const healthyB = createControlledResponse();
    const readB = contextStorage.run(ctxB, () => budget.readResponse(healthyB.response, 30));
    healthyB.push(bytesOf(25, 66));
    healthyB.close();
    const responseB = await readB;
    expect((await responseB.arrayBuffer()).byteLength).toBe(25);

    stalledA1.close();
    stalledA2.close();
    expect((await (await readA1).arrayBuffer()).byteLength).toBe(20);
    expect((await (await readA2).arrayBuffer()).byteLength).toBe(20);
    expect(budget.snapshot().globalBytes).toBe(0);
    expect(budget.snapshot().scopeBytes.size).toBe(0);
  });

  it("shares per-session scope across subagents via ParentSessionKey.rootSessionId", async () => {
    const budget = createResponseByteBudget({
      idleTimeoutMs: 5_000,
      maxGlobalBytes: 100,
      maxScopeBytes: 40,
      maxWaitMs: 30,
    });

    const parentCtx = new ContextContainer();
    parentCtx.set(SessionIdKey, "root-1");
    const childCtx = new ContextContainer();
    childCtx.set(SessionIdKey, "child-1");
    childCtx.set(ParentSessionKey, {
      callId: "call-1",
      rootSessionId: "root-1",
      sessionId: "root-1",
      turn: { id: "turn-1", sequence: 0 },
    });

    const parentStream = createControlledResponse();
    const childStream = createControlledResponse();

    const parentRead = contextStorage.run(parentCtx, () =>
      budget.readResponse(parentStream.response, 30),
    );
    parentStream.push(bytesOf(30));
    await flushMicrotasks();

    const childRead = contextStorage.run(childCtx, () =>
      budget.readResponse(childStream.response, 30),
    );
    childStream.push(bytesOf(15));
    await expect(childRead).rejects.toThrow(ResponseTooLargeError);

    parentStream.close();
    await parentRead;
    expect(budget.snapshot().globalBytes).toBe(0);
  });

  it("queues unrelated sessions fairly when global budget is temporarily full and resumes on release", async () => {
    const budget = createResponseByteBudget({
      idleTimeoutMs: 5_000,
      maxGlobalBytes: 80,
      maxScopeBytes: 40,
      maxWaitMs: 2_000,
    });

    const streamA = createControlledResponse();
    const streamB = createControlledResponse();
    const streamC = createControlledResponse();

    const readA = budget.readResponse(streamA.response, 40, { scope: "session:a" });
    const readB = budget.readResponse(streamB.response, 40, { scope: "session:b" });
    streamA.push(bytesOf(40, 65));
    streamB.push(bytesOf(40, 66));
    await flushMicrotasks();
    expect(budget.snapshot().globalBytes).toBe(80);

    let cCompleted = false;
    const readC = budget.readResponse(streamC.response, 30, { scope: "session:c" }).then((res) => {
      cCompleted = true;
      return res;
    });
    streamC.push(bytesOf(30, 67));
    streamC.close();
    await flushMicrotasks();
    expect(cCompleted).toBe(false);

    streamA.close();
    await readA;

    const responseC = await readC;
    expect(cCompleted).toBe(true);
    expect(new Uint8Array(await responseC.arrayBuffer())).toEqual(bytesOf(30, 67));

    streamB.close();
    await readB;
    expect(budget.snapshot().globalBytes).toBe(0);
    expect(budget.snapshot().scopeBytes.size).toBe(0);
  });

  it("aborts stalled streams after idleTimeoutMs and releases reserved bytes promptly", async () => {
    const budget = createResponseByteBudget({
      idleTimeoutMs: 120,
      maxGlobalBytes: 100,
      maxScopeBytes: 40,
    });

    const stalled = createControlledResponse();
    const readPromise = budget.readResponse(stalled.response, 40, { scope: "session:stalled" });
    stalled.push(bytesOf(35));
    await flushMicrotasks();
    expect(budget.snapshot().globalBytes).toBe(35);

    await expect(readPromise).rejects.toThrow(ResponseReadTimeoutError);
    expect(stalled.cancelled()).toBe(true);
    expect(budget.snapshot().globalBytes).toBe(0);
    expect(budget.snapshot().scopeBytes.size).toBe(0);
  });

  it("does not let empty chunks reset the stalled-read deadline", async () => {
    const budget = createResponseByteBudget({
      idleTimeoutMs: 80,
      maxGlobalBytes: 100,
      maxScopeBytes: 40,
    });

    const trickle = createControlledResponse();
    const readPromise = budget.readResponse(trickle.response, 40, { scope: "session:empty" });
    trickle.push(bytesOf(10));
    const interval = setInterval(() => {
      try {
        trickle.push(new Uint8Array(0));
      } catch {}
    }, 15);

    try {
      await expect(readPromise).rejects.toThrow(ResponseReadTimeoutError);
    } finally {
      clearInterval(interval);
    }
    expect(budget.snapshot().globalBytes).toBe(0);
  });

  it("cancels and releases reservations when AbortSignal aborts during a stalled read or queue wait", async () => {
    const budget = createResponseByteBudget({
      idleTimeoutMs: 5_000,
      maxGlobalBytes: 60,
      maxScopeBytes: 40,
      maxWaitMs: 5_000,
    });

    const controllerA = new AbortController();
    const streamA = createControlledResponse();
    const readA = budget.readResponse(streamA.response, 40, {
      scope: "session:a",
      signal: controllerA.signal,
    });
    streamA.push(bytesOf(40));
    await flushMicrotasks();
    expect(budget.snapshot().globalBytes).toBe(40);

    const controllerB = new AbortController();
    const streamB = createControlledResponse();
    const readB = budget.readResponse(streamB.response, 30, {
      scope: "session:b",
      signal: controllerB.signal,
    });
    streamB.push(bytesOf(30));
    await flushMicrotasks();

    controllerB.abort(new Error("caller cancelled"));
    await expect(readB).rejects.toThrow("caller cancelled");
    expect(streamB.cancelled()).toBe(true);

    controllerA.abort(new Error("stream cancelled"));
    await expect(readA).rejects.toThrow("stream cancelled");
    expect(streamA.cancelled()).toBe(true);
    expect(budget.snapshot().globalBytes).toBe(0);
    expect(budget.snapshot().scopeBytes.size).toBe(0);
  });

  it("permits a single download whose maxResponseSize exceeds maxScopeBytes while still capping concurrency", async () => {
    const budget = createResponseByteBudget({
      idleTimeoutMs: 5_000,
      maxGlobalBytes: 100,
      maxScopeBytes: 40,
      maxWaitMs: 30,
    });

    const large = createControlledResponse();
    const second = createControlledResponse();

    const readLarge = budget.readResponse(large.response, 70, { scope: "session:attach" });
    large.push(bytesOf(60, 68));
    await flushMicrotasks();
    expect(budget.snapshot().scopeBytes.get("session:attach")).toBe(60);

    const readSecond = budget.readResponse(second.response, 20, { scope: "session:attach" });
    second.push(bytesOf(15));
    await expect(readSecond).rejects.toThrow(ResponseTooLargeError);

    large.close();
    const responseLarge = await readLarge;
    expect((await responseLarge.arrayBuffer()).byteLength).toBe(60);
    expect(budget.snapshot().globalBytes).toBe(0);
  });

  it("enforces declared Content-Length and streamed per-response limits via readBoundedResponse", async () => {
    const declared = new Response("hello", { headers: { "content-length": "101" } });
    await expect(readBoundedResponse(declared, 100)).rejects.toThrow(ResponseTooLargeError);

    const streamed = createControlledResponse();
    const readPromise = readBoundedResponse(streamed.response, 10);
    streamed.push(bytesOf(6));
    streamed.push(bytesOf(5));
    await expect(readPromise).rejects.toThrow(ResponseTooLargeError);
    expect(streamed.cancelled()).toBe(true);
  });

  it("never pulls or retains uncharged chunks past maxGlobalBytes while concurrent readers are queued", async () => {
    const maxGlobalBytes = 100;
    const budget = createResponseByteBudget({
      idleTimeoutMs: 5_000,
      maxGlobalBytes,
      maxScopeBytes: 40,
      maxWaitMs: 2_000,
    });

    let livePulledBytes = 0;
    let peakPulledBytes = 0;

    const createPullTrackedResponse = (chunks: readonly Uint8Array[], autoClose: boolean) => {
      let idx = 0;
      let pulled = 0;
      let closed = false;
      let ctrl!: ReadableStreamDefaultController<Uint8Array>;
      const releasePulled = () => {
        if (pulled > 0) {
          livePulledBytes -= pulled;
          pulled = 0;
        }
      };
      const stream = new ReadableStream<Uint8Array>(
        {
          cancel() {
            releasePulled();
          },
          pull(controller) {
            ctrl = controller;
            if (idx < chunks.length) {
              const chunk = chunks[idx++]!;
              pulled += chunk.byteLength;
              livePulledBytes += chunk.byteLength;
              if (livePulledBytes > peakPulledBytes) peakPulledBytes = livePulledBytes;
              controller.enqueue(chunk);
            } else if (autoClose || closed) {
              releasePulled();
              controller.close();
            }
          },
        },
        { highWaterMark: 0 },
      );
      return {
        close() {
          closed = true;
          releasePulled();
          ctrl.close();
        },
        response: new Response(stream, { status: 200 }),
      };
    };

    const holderA = createPullTrackedResponse([bytesOf(40, 65)], false);
    const holderB = createPullTrackedResponse([bytesOf(40, 66)], false);
    const readA = budget.readResponse(holderA.response, 40, { scope: "session:a" });
    const readB = budget.readResponse(holderB.response, 40, { scope: "session:b" });
    await flushMicrotasks();

    expect(budget.snapshot().globalBytes).toBe(80);
    expect(livePulledBytes).toBe(80);

    const queuedStreams = Array.from({ length: 6 }, (_, i) =>
      createPullTrackedResponse([bytesOf(30, 67 + i)], true),
    );
    const queuedReads = queuedStreams.map((entry, i) =>
      budget.readResponse(entry.response, 30, { scope: `session:q${String(i)}` }),
    );

    await flushMicrotasks();

    expect(budget.snapshot().globalBytes).toBe(80);
    expect(livePulledBytes).toBe(80);
    expect(peakPulledBytes).toBeLessThanOrEqual(maxGlobalBytes);

    holderA.close();
    holderB.close();
    await Promise.all([readA, readB]);

    const responses = await Promise.all(queuedReads);
    for (const [i, res] of responses.entries()) {
      expect(new Uint8Array(await res.arrayBuffer())).toEqual(bytesOf(30, 67 + i));
    }
    expect(peakPulledBytes).toBeLessThanOrEqual(maxGlobalBytes);
    expect(livePulledBytes).toBe(0);
    expect(budget.snapshot().globalBytes).toBe(0);
    expect(budget.snapshot().scopeBytes.size).toBe(0);
  });

  it("caps per-scope pre-read reservations so trickling streams in one session cannot starve other sessions", async () => {
    const budget = createResponseByteBudget({
      idleTimeoutMs: 5_000,
      maxGlobalBytes: 64,
      maxScopeBytes: 16,
      maxWaitMs: 2_000,
    });

    const trickling = Array.from({ length: 12 }, () => createControlledResponse());
    const admitted: Promise<Response>[] = [];
    const rejected: Promise<unknown>[] = [];

    for (const [index, entry] of trickling.entries()) {
      const read = budget.readResponse(entry.response, 5, { scope: "session:a" });
      if (index < 3) {
        entry.push(bytesOf(1, 65));
        admitted.push(read);
      } else {
        rejected.push(
          read.then(
            () => undefined,
            (error: unknown) => error,
          ),
        );
      }
    }

    await flushMicrotasks();
    for (const [index, outcome] of (await Promise.all(rejected)).entries()) {
      expect(outcome).toBeInstanceOf(ResponseTooLargeError);
      expect(trickling[index + 3]!.cancelled()).toBe(true);
    }

    expect(budget.snapshot().globalBytes).toBe(3);
    expect(budget.snapshot().scopeBytes.get("session:a")).toBe(3);

    const sessionB = createControlledResponse();
    const readB = budget.readResponse(sessionB.response, 10, { scope: "session:b" });
    sessionB.push(bytesOf(10, 66));
    sessionB.close();
    const responseB = await readB;
    expect(new Uint8Array(await responseB.arrayBuffer())).toEqual(bytesOf(10, 66));

    for (const entry of trickling.slice(0, 3)) {
      entry.close();
    }
    await Promise.all(admitted);

    expect(budget.snapshot().globalBytes).toBe(0);
    expect(budget.snapshot().scopeBytes.size).toBe(0);

    const followupA = createControlledResponse();
    const readFollowupA = budget.readResponse(followupA.response, 16, { scope: "session:a" });
    followupA.push(bytesOf(16, 67));
    followupA.close();
    expect((await (await readFollowupA).arrayBuffer()).byteLength).toBe(16);
  });

  it("rejects queued waiters that exceed their scope cap when draining without head-of-line blocking other sessions", async () => {
    const budget = createResponseByteBudget({
      idleTimeoutMs: 5_000,
      maxGlobalBytes: 64,
      maxScopeBytes: 16,
      maxWaitMs: 2_000,
    });

    const holder1 = createControlledResponse();
    const holder2 = createControlledResponse();
    const holder3 = createControlledResponse();
    const holder4 = createControlledResponse();
    const readH1 = budget.readResponse(holder1.response, 16, { scope: "session:h1" });
    const readH2 = budget.readResponse(holder2.response, 16, { scope: "session:h2" });
    const readH3 = budget.readResponse(holder3.response, 16, { scope: "session:h3" });
    const readH4 = budget.readResponse(holder4.response, 16, { scope: "session:h4" });
    await flushMicrotasks();

    const waitA1 = createControlledResponse();
    const waitA2 = createControlledResponse();
    const waitB = createControlledResponse();

    const readA1 = budget.readResponse(waitA1.response, 10, { scope: "session:a" });
    const readA2Outcome = budget.readResponse(waitA2.response, 10, { scope: "session:a" }).then(
      () => undefined,
      (error: unknown) => error,
    );
    const readB = budget.readResponse(waitB.response, 10, { scope: "session:b" });

    holder1.close();
    holder2.close();
    await Promise.all([readH1, readH2]);

    expect(await readA2Outcome).toBeInstanceOf(ResponseTooLargeError);
    expect(waitA2.cancelled()).toBe(true);

    waitB.push(bytesOf(10, 68));
    waitB.close();
    expect((await (await readB).arrayBuffer()).byteLength).toBe(10);

    waitA1.push(bytesOf(10, 69));
    waitA1.close();
    expect((await (await readA1).arrayBuffer()).byteLength).toBe(10);

    holder3.close();
    holder4.close();
    await Promise.all([readH3, readH4]);
    expect(budget.snapshot().globalBytes).toBe(0);
    expect(budget.snapshot().scopeBytes.size).toBe(0);
  });

  it("queues concurrent tiny responses in one root session instead of rejecting the fourth", async () => {
    const budget = createResponseByteBudget({
      idleTimeoutMs: 5_000,
      maxGlobalBytes: 64 * 1024 * 1024,
      maxScopeBytes: 16 * 1024 * 1024,
      maxWaitMs: 2_000,
    });
    const streams = Array.from({ length: 4 }, () => createControlledResponse());
    const reads = streams.map((s) =>
      budget.readResponse(s.response, 5 * 1024 * 1024, { scope: "session:tiny" }),
    );
    for (const s of streams) {
      s.push(bytesOf(1, 65));
      s.close();
    }
    const responses = await Promise.all(reads);
    for (const r of responses) {
      expect((await r.arrayBuffer()).byteLength).toBe(1);
    }
    expect(budget.snapshot().globalBytes).toBe(0);
    expect(budget.snapshot().scopeBytes.size).toBe(0);
  });
});
