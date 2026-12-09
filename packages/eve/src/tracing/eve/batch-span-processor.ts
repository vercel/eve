import { TraceFlags, context, createContextKey } from "#compiled/@opentelemetry/api/index.js";
import type { SpanExporter, SpanProcessor } from "./otel-configuration.js";

const SUPPRESS_TRACING_KEY = createContextKey("OpenTelemetry SDK Context Key SUPPRESS_TRACING");

const DEFAULTS = {
  exportTimeoutMillis: 30_000,
  maxExportBatchSize: 512,
  maxQueueSize: 2048,
  scheduledDelayMillis: 5_000,
} as const;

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

type BatchProcessorState =
  | {
      readonly status: "running";
      readonly buffer: unknown[];
      readonly timer: ReturnType<typeof setTimeout> | undefined;
      readonly pending: Promise<void>;
    }
  | { readonly status: "stopped"; readonly shutdownPromise: Promise<void> };

type BatchProcessorEvent =
  | { readonly type: "schedule-timer"; readonly timer: ReturnType<typeof setTimeout> }
  | { readonly type: "clear-timer" }
  | { readonly type: "set-pending"; readonly pending: Promise<void> }
  | { readonly type: "shutdown"; readonly shutdownPromise: Promise<void> };

function transitionBatchProcessor(
  state: BatchProcessorState,
  event: BatchProcessorEvent,
): BatchProcessorState {
  switch (event.type) {
    case "schedule-timer":
      if (state.status !== "running") {
        throw new Error(`Cannot schedule span drain timer in "${state.status}" state.`);
      }
      if (state.timer !== undefined) {
        throw new Error("Span drain timer is already scheduled.");
      }
      return { ...state, timer: event.timer };
    case "clear-timer":
      if (state.status !== "running") return state;
      if (state.timer !== undefined) clearTimeout(state.timer);
      return { ...state, timer: undefined };
    case "set-pending":
      if (state.status !== "running") {
        throw new Error(`Cannot schedule span drain in "${state.status}" state.`);
      }
      return { ...state, pending: event.pending };
    case "shutdown":
      if (state.status === "stopped") return state;
      if (state.timer !== undefined) clearTimeout(state.timer);
      return { status: "stopped", shutdownPromise: event.shutdownPromise };
  }
}

export function batchSpanProcessor(
  exporter: SpanExporter,
  options: BatchSpanProcessorOptions = {},
): SpanProcessor {
  const report = (message: string, details: { error?: unknown; timeoutMillis?: number }) => {
    try {
      options.diagnostic?.(message, details);
    } catch {}
  };
  const exportTimeoutMillis = options.exportTimeoutMillis ?? DEFAULTS.exportTimeoutMillis;
  const maxExportBatchSize = options.maxExportBatchSize ?? DEFAULTS.maxExportBatchSize;
  const maxQueueSize = options.maxQueueSize ?? DEFAULTS.maxQueueSize;
  const scheduledDelayMillis = options.scheduledDelayMillis ?? DEFAULTS.scheduledDelayMillis;

  let state: BatchProcessorState = {
    status: "running",
    buffer: [],
    timer: undefined,
    pending: Promise.resolve(),
  };

  function cancelTimer(): void {
    state = transitionBatchProcessor(state, { type: "clear-timer" });
  }

  function scheduleDrain(): void {
    if (state.status !== "running" || state.timer !== undefined) return;
    const timer = setTimeout(() => {
      if (state.status !== "running") return;
      state = transitionBatchProcessor(state, { type: "clear-timer" });
      void drain();
    }, scheduledDelayMillis);
    timer.unref?.();
    state = transitionBatchProcessor(state, { type: "schedule-timer", timer });
  }

  function drain(): Promise<void> {
    if (state.status !== "running") return Promise.resolve();
    return waitForExporter(pendingDrain(state), "span export").then(() => undefined);
  }

  async function exportBatch(batch: readonly unknown[]): Promise<void> {
    try {
      await new Promise<void>((resolve, reject) => {
        try {
          context.with(context.active().setValue(SUPPRESS_TRACING_KEY, true), () => {
            exporter.export(batch, (result) => {
              if (result.code === 0) {
                resolve();
                return;
              }
              reject(result.error ?? new Error("Span export failed."));
            });
          });
        } catch (error: unknown) {
          reject(error instanceof Error ? error : new Error(String(error)));
        }
      });
    } catch (error: unknown) {
      report("span export failed", { error });
    }
  }

  return {
    async forceFlush() {
      if (state.status !== "running") return;
      const drained = await waitForExporter(pendingDrain(state), "span export");
      if (!drained || exporter.forceFlush === undefined) return;
      await waitForExporter(
        settleExporter("exporter flush", exporter.forceFlush),
        "exporter flush",
      );
    },
    onEnd(span) {
      if (state.status !== "running") return;
      if (!isSampled(span)) return;
      if (state.buffer.length >= maxQueueSize) return;

      state.buffer.push(span);
      if (state.buffer.length >= maxExportBatchSize) {
        void drain();
        return;
      }
      scheduleDrain();
    },
    onStart() {},
    shutdown() {
      if (state.status === "stopped") return state.shutdownPromise;
      const draining = pendingDrain(state);
      const shutdownPromise = (async () => {
        const drained = await waitForExporter(draining, "span export");
        if (!drained) {
          void draining.then(() => settleExporter("exporter shutdown", exporter.shutdown));
          return;
        }
        await waitForExporter(
          settleExporter("exporter shutdown", exporter.shutdown),
          "exporter shutdown",
        );
      })();
      state = transitionBatchProcessor(state, { type: "shutdown", shutdownPromise });
      return shutdownPromise;
    },
  };

  function pendingDrain(
    running: Extract<BatchProcessorState, { readonly status: "running" }>,
  ): Promise<void> {
    cancelTimer();
    const { buffer } = running;
    const next = running.pending.then(async () => {
      while (buffer.length > 0) {
        const batch = buffer.splice(0, maxExportBatchSize);
        await exportBatch(batch);
      }
    });
    state = transitionBatchProcessor(state, { type: "set-pending", pending: next });
    return next;
  }

  async function waitForExporter(operation: Promise<void>, name: string): Promise<boolean> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<false>((resolve) => {
      timer = setTimeout(() => {
        report(`${name} timed out; preserving exporter serialization`, {
          timeoutMillis: exportTimeoutMillis,
        });
        resolve(false);
      }, exportTimeoutMillis);
      timer.unref?.();
    });
    const completed = operation.then(() => true);
    try {
      return await Promise.race([completed, timeout]);
    } finally {
      clearTimeout(timer);
    }
  }

  async function settleExporter(name: string, operation: () => Promise<void>): Promise<void> {
    try {
      await operation.call(exporter);
    } catch (error: unknown) {
      report(`${name} failed`, { error });
    }
  }
}

function isSampled(span: unknown): boolean {
  if (typeof span !== "object" || span === null || !("spanContext" in span)) return false;
  const spanContext = (span as { readonly spanContext?: unknown }).spanContext;
  if (typeof spanContext !== "function") return false;
  const context = Reflect.apply(spanContext, span, []) as { readonly traceFlags?: unknown };
  return (
    typeof context.traceFlags === "number" &&
    (context.traceFlags & TraceFlags.SAMPLED) === TraceFlags.SAMPLED
  );
}
