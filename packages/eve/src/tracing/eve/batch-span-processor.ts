import { TraceFlags, context, createContextKey } from "#compiled/@opentelemetry/api/index.js";
import type { SpanExporter, SpanProcessor } from "./otel-configuration.js";

const SUPPRESS_TRACING_KEY = createContextKey("OpenTelemetry SDK Context Key SUPPRESS_TRACING");

interface BatchSpanProcessorOptions {
  readonly diagnostic?: (
    message: string,
    details: { error?: unknown; timeoutMillis?: number },
  ) => void;
  readonly exportTimeoutMillis?: number;
  readonly maxExportBatchSize?: number;
  readonly maxQueueSize?: number;
  readonly scheduledDelayMillis?: number;
}

const isSampled = (span: unknown): boolean => {
  if (typeof span !== "object" || span === null || !("spanContext" in span)) return false;
  const fn = (span as { readonly spanContext?: unknown }).spanContext;
  if (typeof fn !== "function") return false;
  const ctx = Reflect.apply(fn, span, []) as { readonly traceFlags?: unknown };
  return (
    typeof ctx.traceFlags === "number" &&
    (ctx.traceFlags & TraceFlags.SAMPLED) === TraceFlags.SAMPLED
  );
};

export function batchSpanProcessor(
  exporter: SpanExporter,
  options: BatchSpanProcessorOptions = {},
): SpanProcessor {
  const exportTimeoutMillis = options.exportTimeoutMillis ?? 30_000;
  const maxExportBatchSize = options.maxExportBatchSize ?? 512;
  const maxQueueSize = options.maxQueueSize ?? 2048;
  const scheduledDelayMillis = options.scheduledDelayMillis ?? 5_000;

  const buffer: unknown[] = [];
  let timer: ReturnType<typeof setTimeout> | undefined;
  let pending = Promise.resolve();
  let shutdownPromise: Promise<void> | undefined;

  const report = (message: string, details: { error?: unknown; timeoutMillis?: number }) => {
    try {
      options.diagnostic?.(message, details);
    } catch {}
  };

  const clearTimer = () => {
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
  };

  async function exportBatch(batch: readonly unknown[]): Promise<void> {
    try {
      await new Promise<void>((resolve, reject) => {
        try {
          context.with(context.active().setValue(SUPPRESS_TRACING_KEY, true), () => {
            exporter.export(batch, (res) =>
              res.code === 0 ? resolve() : reject(res.error ?? new Error("Span export failed.")),
            );
          });
        } catch (err) {
          reject(err instanceof Error ? err : new Error(String(err)));
        }
      });
    } catch (error) {
      report("span export failed", { error });
    }
  }

  function enqueueDrain(): Promise<void> {
    clearTimer();
    pending = pending.then(async () => {
      while (buffer.length > 0) await exportBatch(buffer.splice(0, maxExportBatchSize));
    });
    return pending;
  }

  async function waitFor(op: Promise<void>, name: string): Promise<boolean> {
    let t: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<false>((resolve) => {
      t = setTimeout(() => {
        report(`${name} timed out; preserving exporter serialization`, {
          timeoutMillis: exportTimeoutMillis,
        });
        resolve(false);
      }, exportTimeoutMillis);
      t.unref?.();
    });
    try {
      return await Promise.race([op.then(() => true), timeout]);
    } finally {
      clearTimeout(t);
    }
  }

  async function settle(name: string, fn: () => Promise<void>): Promise<void> {
    try {
      await fn.call(exporter);
    } catch (error) {
      report(`${name} failed`, { error });
    }
  }

  return {
    onStart() {},
    onEnd(span) {
      if (shutdownPromise !== undefined || !isSampled(span) || buffer.length >= maxQueueSize)
        return;
      buffer.push(span);
      if (buffer.length >= maxExportBatchSize) {
        void waitFor(enqueueDrain(), "span export");
        return;
      }
      if (timer === undefined) {
        timer = setTimeout(() => {
          timer = undefined;
          if (shutdownPromise === undefined) void waitFor(enqueueDrain(), "span export");
        }, scheduledDelayMillis);
        timer.unref?.();
      }
    },
    async forceFlush() {
      if (shutdownPromise !== undefined) return;
      const drained = await waitFor(enqueueDrain(), "span export");
      if (drained && exporter.forceFlush !== undefined)
        await waitFor(settle("exporter flush", exporter.forceFlush), "exporter flush");
    },
    shutdown() {
      if (shutdownPromise !== undefined) return shutdownPromise;
      const draining = enqueueDrain();
      shutdownPromise = (async () => {
        const drained = await waitFor(draining, "span export");
        if (!drained) {
          void draining.then(() => settle("exporter shutdown", exporter.shutdown));
          return;
        }
        await waitFor(settle("exporter shutdown", exporter.shutdown), "exporter shutdown");
      })();
      return shutdownPromise;
    },
  };
}
