import type { SpanExporter } from "./otel-configuration.js";
import { context, TraceFlags } from "@opentelemetry/api";
import { AsyncLocalStorageContextManager } from "@opentelemetry/context-async-hooks";
import { isTracingSuppressed } from "@opentelemetry/core";
import { afterEach, describe, expect, it, vi } from "vitest";

import { batchSpanProcessor as createBatchSpanProcessor } from "./batch-span-processor.js";
const diagnostics = vi.fn();

function batchSpanProcessor(
  exporter: SpanExporter,
  options: Parameters<typeof createBatchSpanProcessor>[1] = {},
) {
  return createBatchSpanProcessor(exporter, {
    ...options,
    diagnostic: diagnostics,
  });
}

interface RecordingExporter extends SpanExporter {
  readonly batches: readonly (readonly unknown[])[];
}

function recordingExporter(behavior: { readonly fail?: boolean } = {}): RecordingExporter {
  const batches: (readonly unknown[])[] = [];
  return {
    batches,
    export: (spans, resultCallback) => {
      batches.push([...spans]);
      resultCallback(
        behavior.fail === true ? { code: 1, error: new Error("refused") } : { code: 0 },
      );
    },
    shutdown: async () => undefined,
  };
}

function span(index: number, traceFlags: TraceFlags = TraceFlags.SAMPLED): unknown {
  return { index, spanContext: () => ({ traceFlags }) };
}

function batchIndexes(batches: readonly (readonly unknown[])[]): number[][] {
  return batches.map((batch) => batch.map((item) => (item as { readonly index: number }).index));
}

describe("batchSpanProcessor", () => {
  afterEach(() => {
    diagnostics.mockClear();
    vi.useRealTimers();
    context.disable();
  });

  it("exports once the batch size is reached, without waiting for the timer", async () => {
    const exporter = recordingExporter();
    const processor = batchSpanProcessor(exporter, {
      maxExportBatchSize: 2,
      scheduledDelayMillis: 60_000,
    });

    processor.onEnd(span(1));
    expect(exporter.batches).toHaveLength(0);

    processor.onEnd(span(2));
    await processor.forceFlush();

    expect(batchIndexes(exporter.batches)).toStrictEqual([[1, 2]]);
  });

  it("splits a flush larger than one batch", async () => {
    const exporter = recordingExporter();
    const processor = batchSpanProcessor(exporter, { maxExportBatchSize: 2 });

    for (const index of [1, 2, 3]) processor.onEnd(span(index));
    await processor.forceFlush();

    expect(batchIndexes(exporter.batches)).toStrictEqual([[1, 2], [3]]);
  });

  it("drops spans past the queue limit rather than growing without bound", async () => {
    const exporter = recordingExporter();
    const processor = batchSpanProcessor(exporter, {
      maxExportBatchSize: 100,
      maxQueueSize: 2,
    });

    for (const index of [1, 2, 3, 4]) processor.onEnd(span(index));
    await processor.forceFlush();

    expect(batchIndexes(exporter.batches)).toStrictEqual([[1, 2]]);
  });

  it("logs a refused export rather than failing the turn that produced it", async () => {
    const processor = batchSpanProcessor(recordingExporter({ fail: true }), {
      maxExportBatchSize: 1,
    });

    processor.onEnd(span(1));
    await expect(processor.forceFlush()).resolves.toBeUndefined();
    expect(diagnostics).toHaveBeenCalledWith("span export failed", expect.anything());
  });

  it("exports only sampled spans", async () => {
    const exporter = recordingExporter();
    const processor = batchSpanProcessor(exporter);

    processor.onEnd(span(1, TraceFlags.NONE));
    processor.onEnd(span(2));
    await processor.forceFlush();

    expect(batchIndexes(exporter.batches)).toStrictEqual([[2]]);
  });

  it("suppresses tracing while an exporter runs", async () => {
    const manager = new AsyncLocalStorageContextManager().enable();
    context.setGlobalContextManager(manager);
    const suppressed: boolean[] = [];
    const exporter: SpanExporter = {
      export: (_spans, resultCallback) => {
        suppressed.push(isTracingSuppressed(context.active()));
        resultCallback({ code: 0 });
      },
      shutdown: async () => undefined,
    };
    const processor = batchSpanProcessor(exporter);

    processor.onEnd(span(1));
    await processor.forceFlush();

    expect(suppressed).toEqual([true]);
    expect(isTracingSuppressed(context.active())).toBe(false);
    manager.disable();
  });

  it("does not overlap a later batch after the first times out", async () => {
    vi.useFakeTimers();
    const batches: (readonly unknown[])[] = [];
    const callbacks: Array<(result: { code: number }) => void> = [];
    const exporter: SpanExporter = {
      export: (spans, resultCallback) => {
        batches.push([...spans]);
        callbacks.push(resultCallback);
      },
      shutdown: async () => undefined,
    };
    const processor = batchSpanProcessor(exporter, {
      exportTimeoutMillis: 10,
      maxExportBatchSize: 1,
    });

    processor.onEnd(span(1));
    await vi.advanceTimersByTimeAsync(0);
    processor.onEnd(span(2));
    const flushed = processor.forceFlush();
    let flushSettled = false;
    void flushed.then(() => {
      flushSettled = true;
    });
    await vi.advanceTimersByTimeAsync(10);

    expect(batchIndexes(batches)).toStrictEqual([[1]]);
    expect(flushSettled).toBe(true);
    callbacks[0]?.({ code: 0 });
    await vi.advanceTimersByTimeAsync(0);
    expect(batchIndexes(batches)).toStrictEqual([[1], [2]]);
    callbacks[1]?.({ code: 0 });
    await flushed;
    expect(diagnostics).toHaveBeenCalledWith(
      "span export timed out; preserving exporter serialization",
      expect.anything(),
    );
  });

  it("continues exporting after exporter forceFlush times out", async () => {
    vi.useFakeTimers();
    const exporter = recordingExporter() as RecordingExporter & {
      forceFlush: () => Promise<void>;
    };
    exporter.forceFlush = () => new Promise(() => {});
    const processor = batchSpanProcessor(exporter, {
      exportTimeoutMillis: 10,
      maxExportBatchSize: 1,
    });

    processor.onEnd(span(1));
    const flushed = processor.forceFlush();
    await vi.advanceTimersByTimeAsync(10);
    await flushed;

    processor.onEnd(span(2));
    await vi.advanceTimersByTimeAsync(0);

    expect(batchIndexes(exporter.batches)).toStrictEqual([[1], [2]]);
    expect(diagnostics).toHaveBeenCalledWith(
      "exporter flush timed out; preserving exporter serialization",
      expect.anything(),
    );
  });

  it("drains queued batches and closes the exporter after shutdown times out", async () => {
    vi.useFakeTimers();
    const batches: (readonly unknown[])[] = [];
    const callbacks: Array<(result: { code: number }) => void> = [];
    const shutdown = vi.fn(async () => undefined);
    const exporter: SpanExporter = {
      export: (spans, resultCallback) => {
        batches.push([...spans]);
        callbacks.push(resultCallback);
      },
      shutdown,
    };
    const processor = batchSpanProcessor(exporter, {
      exportTimeoutMillis: 10,
      maxExportBatchSize: 1,
    });

    processor.onEnd(span(1));
    await vi.advanceTimersByTimeAsync(0);
    processor.onEnd(span(2));
    const stopped = processor.shutdown();
    await vi.advanceTimersByTimeAsync(10);
    await stopped;
    expect(shutdown).not.toHaveBeenCalled();

    callbacks[0]?.({ code: 0 });
    await vi.advanceTimersByTimeAsync(0);
    expect(batchIndexes(batches)).toStrictEqual([[1], [2]]);
    callbacks[1]?.({ code: 0 });
    await vi.advanceTimersByTimeAsync(0);
    expect(shutdown).toHaveBeenCalledOnce();
    expect(diagnostics).toHaveBeenCalledWith(
      "span export timed out; preserving exporter serialization",
      expect.anything(),
    );
  });

  it("drains and then closes the exporter on shutdown, and takes nothing after", async () => {
    const exporter = recordingExporter();
    const shutdown = vi.spyOn(exporter, "shutdown");
    const processor = batchSpanProcessor(exporter, { scheduledDelayMillis: 60_000 });

    processor.onEnd(span(1));
    await processor.shutdown();
    processor.onEnd(span(2));
    await processor.forceFlush();

    expect(batchIndexes(exporter.batches)).toStrictEqual([[1]]);
    expect(shutdown).toHaveBeenCalledOnce();
  });

  it("is idempotent across concurrent and repeated shutdown calls", async () => {
    const exporter = recordingExporter();
    const shutdown = vi.spyOn(exporter, "shutdown");
    const processor = batchSpanProcessor(exporter, { scheduledDelayMillis: 60_000 });

    processor.onEnd(span(1));
    await Promise.all([processor.shutdown(), processor.shutdown()]);
    await processor.shutdown();

    expect(batchIndexes(exporter.batches)).toStrictEqual([[1]]);
    expect(shutdown).toHaveBeenCalledOnce();
  });
});
