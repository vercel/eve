import { TraceFlags, context, createContextKey } from "#compiled/@opentelemetry/api/index.js";
import type { SpanExporter, SpanProcessor } from "./otel-configuration.js";

const SUPPRESS_TRACING_KEY = createContextKey("OpenTelemetry SDK Context Key SUPPRESS_TRACING");

export interface BatchSpanProcessorOptions {
  readonly diagnostic?: (
    message: string,
    details: { error?: unknown; timeoutMillis?: number },
  ) => void;
  readonly exportTimeoutMillis?: number;
  readonly maxExportBatchSize?: number;
  readonly maxQueueSize?: number;
  readonly scheduledDelayMillis?: number;
}

function isSampled(span: unknown): boolean {
  if (typeof span !== "object" || span === null || !("spanContext" in span)) return false;
  const spanContext = (span as { readonly spanContext?: unknown }).spanContext;
  if (typeof spanContext !== "function") return false;
  const value = Reflect.apply(spanContext, span, []) as { readonly traceFlags?: unknown };
  return (
    typeof value.traceFlags === "number" &&
    (value.traceFlags & TraceFlags.SAMPLED) === TraceFlags.SAMPLED
  );
}

export function batchSpanProcessor(
  exporter: SpanExporter,
  options: BatchSpanProcessorOptions = {},
): SpanProcessor {
  const exportTimeoutMillis = options.exportTimeoutMillis ?? 30_000;
  const maxExportBatchSize = options.maxExportBatchSize ?? 512;
  const maxQueueSize = options.maxQueueSize ?? 2048;
  const scheduledDelayMillis = options.scheduledDelayMillis ?? 5_000;

  const queue: unknown[] = [];
  let timer: ReturnType<typeof setTimeout> | undefined;
  let pending = Promise.resolve();
  let stopped: Promise<void> | undefined;

  const report = (message: string, details: { error?: unknown; timeoutMillis?: number }) => {
    try {
      options.diagnostic?.(message, details);
    } catch {}
  };

  function exportBatch(batch: readonly unknown[]): Promise<void> {
    return new Promise((resolve) => {
      try {
        context.with(context.active().setValue(SUPPRESS_TRACING_KEY, true), () =>
          exporter.export(batch, (result) => {
            if (result.code !== 0) report("span export failed", { error: result.error });
            resolve();
          }),
        );
      } catch (error) {
        report("span export failed", { error });
        resolve();
      }
    });
  }

  function drain(): Promise<void> {
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
    pending = pending.then(async () => {
      while (queue.length > 0) await exportBatch(queue.splice(0, maxExportBatchSize));
    });
    return pending;
  }

  async function bounded(operation: Promise<void>, name: string): Promise<boolean> {
    let timeout: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        operation.then(() => true),
        new Promise<false>((resolve) => {
          timeout = setTimeout(() => {
            report(`${name} timed out; preserving exporter serialization`, {
              timeoutMillis: exportTimeoutMillis,
            });
            resolve(false);
          }, exportTimeoutMillis);
          timeout.unref?.();
        }),
      ]);
    } finally {
      clearTimeout(timeout);
    }
  }

  async function settle(name: string, operation: () => Promise<void>): Promise<void> {
    try {
      await operation.call(exporter);
    } catch (error) {
      report(`${name} failed`, { error });
    }
  }

  return {
    onStart() {},
    onEnd(span) {
      if (stopped !== undefined || !isSampled(span) || queue.length >= maxQueueSize) return;
      queue.push(span);
      if (queue.length >= maxExportBatchSize) {
        void bounded(drain(), "span export");
      } else if (timer === undefined) {
        timer = setTimeout(() => {
          timer = undefined;
          if (stopped === undefined) void bounded(drain(), "span export");
        }, scheduledDelayMillis);
        timer.unref?.();
      }
    },
    async forceFlush() {
      if (stopped !== undefined) return;
      const drained = await bounded(drain(), "span export");
      if (drained && exporter.forceFlush !== undefined)
        await bounded(settle("exporter flush", exporter.forceFlush), "exporter flush");
    },
    shutdown() {
      if (stopped !== undefined) return stopped;
      const draining = drain();
      stopped = (async () => {
        if (!(await bounded(draining, "span export"))) {
          void draining.then(() => settle("exporter shutdown", exporter.shutdown));
          return;
        }
        await bounded(settle("exporter shutdown", exporter.shutdown), "exporter shutdown");
      })();
      return stopped;
    },
  };
}
