import { mkdir } from "node:fs/promises";
import { join } from "node:path";

import { JsonTraceSerializer } from "#compiled/@opentelemetry/otlp-transformer/index.js";
import type { SpanProcessor } from "#compiled/@vercel/otel/index.js";
import { createLogger, formatError } from "#internal/logging.js";
import { atomicWriteFile } from "#shared/atomic-write-file.js";
import { indexLocalTraceConversation } from "#tracing/local/trace-discovery-index.js";

const log = createLogger("harness.local-trace-span-processor");

export const resolveLocalTraceSchemaDirectory = (appRoot: string): string =>
  join(appRoot, ".eve", "traces", "v1");

export const resolveLocalTraceSegmentsDirectory = (appRoot: string, traceId: string): string =>
  join(resolveLocalTraceSchemaDirectory(appRoot), traceId, "segments");

const isHexId = (v: string, len: number): boolean => v.length === len && /^[0-9a-f]+$/u.test(v);

export class LocalTraceSpanProcessor implements SpanProcessor {
  readonly #appRoot: string;
  #queue = Promise.resolve();
  #reported = false;

  constructor(appRoot: string) {
    this.#appRoot = appRoot;
  }

  forceFlush = (): Promise<void> => this.#queue;
  shutdown = (): Promise<void> => this.#queue;
  onStart(): void {}

  onEnd(span: unknown): void {
    if (
      typeof span !== "object" ||
      span === null ||
      !("attributes" in span) ||
      !("spanContext" in span) ||
      typeof span.spanContext !== "function"
    )
      return;
    const { spanId, traceId } = (span.spanContext as () => { spanId: string; traceId: string })();
    if (!isHexId(traceId, 32) || !isHexId(spanId, 16)) return;
    const payload = JsonTraceSerializer.serializeRequest([span as never]);
    if (payload === undefined) return;
    const cid = (span.attributes as Record<string, unknown>)["gen_ai.conversation.id"];
    const conversationId = typeof cid === "string" && cid.length > 0 ? cid : undefined;
    this.#queue = this.#queue
      .then(async () => {
        const traceDirectory = join(resolveLocalTraceSchemaDirectory(this.#appRoot), traceId);
        const segmentsDirectory = join(traceDirectory, "segments");
        await mkdir(segmentsDirectory, { recursive: true });
        await atomicWriteFile(join(segmentsDirectory, `${spanId}.otlp.json`), payload);
        if (conversationId !== undefined)
          await indexLocalTraceConversation({ conversationId, traceDirectory });
      })
      .catch((error: unknown) => {
        if (!this.#reported) {
          this.#reported = true;
          log.warn("local trace persistence failed", { error: formatError(error) });
        }
      });
  }
}
