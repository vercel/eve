import { createHash } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { JsonTraceSerializer } from "#compiled/@opentelemetry/otlp-transformer/index.js";
import type { SpanProcessor } from "#compiled/@vercel/otel/index.js";
import { createLogger, formatError } from "#internal/logging.js";
import { atomicWriteFile } from "#shared/atomic-write-file.js";

const log = createLogger("harness.local-trace-span-processor");
const INDEX_DIRECTORY = "index/v1";
const CONVERSATIONS_DIRECTORY = `${INDEX_DIRECTORY}/conversations`;
const INDEXED_MARKER = `${INDEX_DIRECTORY}/indexed`;

export interface SpanLike {
  readonly name?: string;
  readonly attributes: Readonly<Record<string, unknown>>;
  readonly instrumentationScope?: { readonly name?: string };
  readonly spanContext: () => { readonly spanId?: string; readonly traceId: string };
}

export function isSpanLike(value: unknown): value is SpanLike {
  return (
    typeof value === "object" &&
    value !== null &&
    "attributes" in value &&
    typeof Reflect.get(value, "spanContext") === "function"
  );
}

const isHexId = (value: string, length: number): boolean =>
  value.length === length && /^[0-9a-f]+$/u.test(value);

export const resolveLocalTraceSchemaDirectory = (appRoot: string): string =>
  join(appRoot, ".eve", "traces", "v1");

export const resolveLocalTraceSegmentsDirectory = (appRoot: string, traceId: string): string =>
  join(resolveLocalTraceSchemaDirectory(appRoot), traceId, "segments");

export function localTraceConversationMarker(conversationId: string): string {
  return `${CONVERSATIONS_DIRECTORY}/${createHash("sha256").update(conversationId).digest("hex")}`;
}

export function localTraceIndexedMarker(): string {
  return INDEXED_MARKER;
}

export async function indexLocalTraceConversation(input: {
  readonly conversationId: string;
  readonly traceDirectory: string;
}): Promise<void> {
  const { conversationId, traceDirectory } = input;
  await mkdir(join(traceDirectory, CONVERSATIONS_DIRECTORY), { recursive: true });
  await createMarker(join(traceDirectory, localTraceConversationMarker(conversationId)));
  await createMarker(join(traceDirectory, INDEXED_MARKER));
}

async function createMarker(path: string): Promise<void> {
  await writeFile(path, "", { flag: "wx" }).catch((error: unknown) => {
    if (!isAlreadyPresent(error)) throw error;
  });
}

const isAlreadyPresent = (error: unknown): boolean =>
  error instanceof Error && "code" in error && error.code === "EEXIST";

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
    if (!isSpanLike(span)) return;
    const { spanId, traceId } = span.spanContext();
    if (!isHexId(traceId, 32) || spanId === undefined || !isHexId(spanId, 16)) return;
    const payload = JsonTraceSerializer.serializeRequest([span as never]);
    if (payload === undefined) return;
    const conversation = span.attributes["gen_ai.conversation.id"];
    const conversationId =
      typeof conversation === "string" && conversation.length > 0 ? conversation : undefined;
    this.#queue = this.#queue
      .then(() => this.#writeSegment(traceId, spanId, payload, conversationId))
      .catch((error: unknown) => this.#reportFailure(error));
  }

  async #writeSegment(
    traceId: string,
    spanId: string,
    payload: Uint8Array,
    conversationId: string | undefined,
  ): Promise<void> {
    const traceDirectory = join(resolveLocalTraceSchemaDirectory(this.#appRoot), traceId);
    const segmentsDirectory = join(traceDirectory, "segments");
    await mkdir(segmentsDirectory, { recursive: true });
    await atomicWriteFile(join(segmentsDirectory, `${spanId}.otlp.json`), payload);
    if (conversationId !== undefined)
      await indexLocalTraceConversation({ conversationId, traceDirectory });
  }

  #reportFailure(error: unknown): void {
    if (this.#reported) return;
    this.#reported = true;
    log.warn("local trace persistence failed", { error: formatError(error) });
  }
}
