import { constants } from "node:fs";
import { mkdir, open } from "node:fs/promises";
import { join } from "node:path";

import { JsonTraceSerializer } from "@opentelemetry/otlp-transformer";
import type { SpanProcessor } from "#instrumentation/tracing/eve/otel-configuration.js";

import { createLogger, formatError } from "#context/logging.js";
import { atomicWriteFile } from "#shared/atomic-write-file.js";
import { indexLocalTraceConversation } from "#instrumentation/tracing/local/trace-discovery-index.js";

interface ReadableSpanLike {
  readonly attributes: Readonly<Record<string, unknown>>;
  readonly spanContext: () => { readonly spanId: string; readonly traceId: string };
}

const log = createLogger("harness.local-trace-span-processor");

const LOCAL_TRACE_SCHEMA_DIRECTORY = "v1";
const LOCAL_TRACE_SEGMENTS_DIRECTORY = "segments";
const LOCAL_TRACE_DIRECTORY_MODE = 0o700;
const LOCAL_TRACE_FILE_MODE = 0o600;

function resolveLocalTraceStoreDirectory(appRoot: string): string {
  return join(appRoot, ".eve", "traces");
}

export function resolveLocalTraceSchemaDirectory(appRoot: string): string {
  return join(resolveLocalTraceStoreDirectory(appRoot), LOCAL_TRACE_SCHEMA_DIRECTORY);
}

function resolveLocalTraceDirectory(appRoot: string, traceId: string): string {
  return join(resolveLocalTraceSchemaDirectory(appRoot), traceId);
}

export function resolveLocalTraceSegmentsDirectory(appRoot: string, traceId: string): string {
  return join(resolveLocalTraceDirectory(appRoot, traceId), LOCAL_TRACE_SEGMENTS_DIRECTORY);
}

export class LocalTraceSpanProcessor implements SpanProcessor {
  readonly #appRoot: string;
  #queue = Promise.resolve();
  #reportedFailure = false;

  constructor(appRoot: string) {
    this.#appRoot = appRoot;
  }

  forceFlush(): Promise<void> {
    return this.#queue;
  }

  onStart(): void {}

  onEnd(span: unknown): void {
    if (!isReadableSpan(span)) return;
    const { spanId, traceId } = span.spanContext();
    if (!isHexId(traceId, 32) || !isHexId(spanId, 16)) return;
    const payload = JsonTraceSerializer.serializeRequest([
      span as Parameters<typeof JsonTraceSerializer.serializeRequest>[0][number],
    ]);
    if (payload === undefined) return;
    const recordedConversationId = span.attributes["gen_ai.conversation.id"];
    const conversationId =
      typeof recordedConversationId === "string" && recordedConversationId.length > 0
        ? recordedConversationId
        : undefined;
    this.#queue = this.#queue
      .then(async () => {
        const traceDirectory = resolveLocalTraceDirectory(this.#appRoot, traceId);
        const segmentsDirectory = resolveLocalTraceSegmentsDirectory(this.#appRoot, traceId);
        await ensurePrivateDirectoryChain(this.#appRoot, [
          { name: ".eve", tighten: false },
          { name: "traces", tighten: true },
          { name: LOCAL_TRACE_SCHEMA_DIRECTORY, tighten: true },
          { name: traceId, tighten: true },
          { name: LOCAL_TRACE_SEGMENTS_DIRECTORY, tighten: true },
        ]);
        await atomicWriteFile(join(segmentsDirectory, `${spanId}.otlp.json`), payload, {
          mode: LOCAL_TRACE_FILE_MODE,
        });
        if (conversationId !== undefined) {
          await indexLocalTraceConversation({ conversationId, traceDirectory });
        }
      })
      .catch((error: unknown) => {
        if (!this.#reportedFailure) {
          this.#reportedFailure = true;
          log.warn("local trace persistence failed", { error: formatError(error) });
        }
      });
  }

  shutdown(): Promise<void> {
    return this.forceFlush();
  }
}

async function ensurePrivateDirectoryChain(
  appRoot: string,
  segments: readonly { readonly name: string; readonly tighten: boolean }[],
): Promise<void> {
  let current = appRoot;
  for (const segment of segments) {
    current = join(current, segment.name);
    try {
      await mkdir(current, segment.tighten ? { mode: LOCAL_TRACE_DIRECTORY_MODE } : undefined);
    } catch (error) {
      if (!isAlreadyPresent(error)) throw error;
    }
    if (process.platform === "win32") continue;
    const handle = await open(
      current,
      constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
    );
    try {
      if (segment.tighten) {
        await handle.chmod(LOCAL_TRACE_DIRECTORY_MODE);
      }
    } finally {
      await handle.close();
    }
  }
}

function isAlreadyPresent(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "EEXIST";
}

function isReadableSpan(value: unknown): value is ReadableSpanLike {
  return (
    typeof value === "object" &&
    value !== null &&
    "attributes" in value &&
    "spanContext" in value &&
    typeof value.spanContext === "function"
  );
}

function isHexId(value: string, length: number): boolean {
  return value.length === length && /^[0-9a-f]+$/u.test(value);
}
