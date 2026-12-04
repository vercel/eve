import type { World } from "#compiled/@workflow/world/index.js";
import { walkCauseChain } from "#shared/errors.js";
import { isRunExpired, isRunNotFound } from "#shared/run-errors.js";

const ABORT_STREAM_PREFIX = "strm_";
const ABORT_STREAM_SUFFIX = "_system_abort";
const HEADER_SIZE = 4;
const MAX_PACKET_SIZE = 100_000_000;
const INITIAL_BACKOFF_MS = 25;
const MAX_BACKOFF_MS = 1_000;
// Mirrors the framed-stream budgets in @workflow/core: bound consecutive short
// sessions, and hard-cap the lifetime total so a leaked reader cannot poll until run expiry.
const MAX_CONSECUTIVE_SHORT_RECONNECTS = 50;
const MAX_TOTAL_RECONNECTS = 1_000;

const wrappedStreams = new WeakSet<object>();

export function reconnectAbortStreams<TWorld extends World>(world: TWorld): TWorld {
  const streams = world.streams;
  if (streams === undefined || typeof streams.get !== "function" || wrappedStreams.has(streams)) {
    return world;
  }
  wrappedStreams.add(streams);

  const originalGet = streams.get.bind(streams);
  const getInfo = typeof streams.getInfo === "function" ? streams.getInfo.bind(streams) : undefined;

  streams.get = async (runId, name, startIndex) => {
    if (!isAbortStreamName(name) || (startIndex !== undefined && startIndex !== 0)) {
      return await originalGet(runId, name, startIndex);
    }
    return createReconnectingAbortStream({
      get: originalGet,
      getInfo,
      initialStartIndex: startIndex,
      name,
      runId,
    });
  };

  return world;
}

function isAbortStreamName(name: string): boolean {
  return (
    name.startsWith(ABORT_STREAM_PREFIX) &&
    name.endsWith(ABORT_STREAM_SUFFIX) &&
    name.length > ABORT_STREAM_PREFIX.length + ABORT_STREAM_SUFFIX.length
  );
}

function isTerminalStreamError(error: unknown): boolean {
  if (isRunExpired(error) || isRunNotFound(error)) return true;
  for (const cause of walkCauseChain(error)) {
    if (
      typeof cause === "object" &&
      cause !== null &&
      "status" in cause &&
      (cause as { readonly status?: unknown }).status === 410
    ) {
      return true;
    }
  }
  return false;
}

function isFormatPrefixBytes(header: Uint8Array): boolean {
  for (let index = 0; index < HEADER_SIZE; index += 1) {
    const byte = header[index]!;
    const isDigit = byte >= 0x30 && byte <= 0x39;
    const isLowerAlpha = byte >= 0x61 && byte <= 0x7a;
    if (!isDigit && !isLowerAlpha) return false;
  }
  return true;
}

function readHeaderBytes(chunks: readonly Uint8Array[]): Uint8Array {
  const header = new Uint8Array(HEADER_SIZE);
  let copied = 0;
  for (const chunk of chunks) {
    const take = Math.min(HEADER_SIZE - copied, chunk.byteLength);
    header.set(chunk.subarray(0, take), copied);
    copied += take;
    if (copied === HEADER_SIZE) break;
  }
  return header;
}

function concatChunks(chunks: readonly Uint8Array[], totalSize: number): Uint8Array {
  if (chunks.length === 1) return chunks[0]!;
  const merged = new Uint8Array(totalSize);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return merged;
}

interface ReconnectingAbortStreamInput {
  readonly get: World["streams"]["get"];
  readonly getInfo: World["streams"]["getInfo"] | undefined;
  readonly initialStartIndex: number | undefined;
  readonly name: string;
  readonly runId: string;
}

function createReconnectingAbortStream(
  input: ReconnectingAbortStreamInput,
): ReadableStream<Uint8Array> {
  let cancelled = false;
  let attempt = 0;
  let backoffMs = INITIAL_BACKOFF_MS;
  let consecutiveShortSessions = 0;
  let totalReconnects = 0;
  let activeReader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  let passthroughReader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  let sleepTimer: ReturnType<typeof setTimeout> | undefined;
  let wakeSleep: (() => void) | undefined;

  /** Sleeps before the next attempt. Returns false once the reconnect budget is spent. */
  async function waitBackoff(attemptStartedAt: number): Promise<boolean> {
    if (cancelled) return true;
    totalReconnects += 1;
    if (Date.now() - attemptStartedAt >= MAX_BACKOFF_MS) {
      backoffMs = INITIAL_BACKOFF_MS;
      consecutiveShortSessions = 0;
    } else {
      consecutiveShortSessions += 1;
    }
    if (
      consecutiveShortSessions > MAX_CONSECUTIVE_SHORT_RECONNECTS ||
      totalReconnects > MAX_TOTAL_RECONNECTS
    ) {
      return false;
    }
    const delayMs = backoffMs;
    backoffMs = Math.min(backoffMs * 2, MAX_BACKOFF_MS);
    await new Promise<void>((resolve) => {
      wakeSleep = resolve;
      sleepTimer = setTimeout(() => {
        sleepTimer = undefined;
        wakeSleep = undefined;
        resolve();
      }, delayMs);
      sleepTimer.unref?.();
    });
    return true;
  }

  async function isStreamFinishedEmpty(): Promise<boolean> {
    if (input.getInfo === undefined) return false;
    try {
      const info = await input.getInfo(input.runId, input.name);
      return info.done && info.tailIndex < 0;
    } catch (error) {
      return isTerminalStreamError(error);
    }
  }

  function releaseReader(reader: ReadableStreamDefaultReader<Uint8Array>, cancel: boolean): void {
    if (activeReader === reader) activeReader = undefined;
    if (passthroughReader === reader) passthroughReader = undefined;
    if (cancel) {
      void reader.cancel().catch(() => {});
    }
  }

  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (cancelled) return;

      if (passthroughReader !== undefined) {
        const reader = passthroughReader;
        try {
          for (;;) {
            const { done, value } = await reader.read();
            if (cancelled) return;
            if (done) {
              releaseReader(reader, false);
              controller.close();
              return;
            }
            if (value !== undefined && value.byteLength > 0) {
              controller.enqueue(value);
              return;
            }
          }
        } catch (error) {
          releaseReader(reader, true);
          if (!cancelled) controller.error(error);
          return;
        }
      }

      while (!cancelled) {
        const attemptStartedAt = Date.now();
        const startIndex = attempt === 0 ? input.initialStartIndex : 0;
        attempt += 1;

        let stream: ReadableStream<Uint8Array>;
        try {
          stream = await input.get(input.runId, input.name, startIndex);
        } catch (error) {
          if (cancelled) return;
          if (isTerminalStreamError(error)) {
            controller.close();
            return;
          }
          if (!(await waitBackoff(attemptStartedAt))) {
            controller.close();
            return;
          }
          continue;
        }

        if (cancelled) {
          void stream.cancel().catch(() => {});
          return;
        }

        const reader = stream.getReader();
        activeReader = reader;

        const chunks: Uint8Array[] = [];
        let bufferedSize = 0;
        let expectedFrameSize: number | undefined;
        let readError: unknown;
        let failed = false;

        try {
          for (;;) {
            const { done, value } = await reader.read();
            if (cancelled) return;
            if (done) {
              releaseReader(reader, false);
              break;
            }
            if (value === undefined || value.byteLength === 0) continue;

            chunks.push(value);
            bufferedSize += value.byteLength;

            if (bufferedSize < HEADER_SIZE) continue;

            if (expectedFrameSize === undefined) {
              const header = readHeaderBytes(chunks);
              const packetLength = isFormatPrefixBytes(header)
                ? undefined
                : new DataView(header.buffer, header.byteOffset, HEADER_SIZE).getUint32(0, false);

              if (
                packetLength === undefined ||
                packetLength < HEADER_SIZE ||
                packetLength > MAX_PACKET_SIZE
              ) {
                passthroughReader = reader;
                controller.enqueue(concatChunks(chunks, bufferedSize));
                return;
              }
              expectedFrameSize = HEADER_SIZE + packetLength;
            }

            if (bufferedSize >= expectedFrameSize) {
              releaseReader(reader, true);
              controller.enqueue(concatChunks(chunks, bufferedSize));
              controller.close();
              return;
            }
          }
        } catch (error) {
          failed = true;
          readError = error;
          releaseReader(reader, true);
        }

        if (cancelled) return;
        if (failed && isTerminalStreamError(readError)) {
          controller.close();
          return;
        }
        if (await isStreamFinishedEmpty()) {
          if (!cancelled) controller.close();
          return;
        }
        if (!(await waitBackoff(attemptStartedAt))) {
          controller.close();
          return;
        }
      }
    },
    cancel(reason) {
      cancelled = true;
      if (sleepTimer !== undefined) {
        clearTimeout(sleepTimer);
        sleepTimer = undefined;
      }
      const wake = wakeSleep;
      wakeSleep = undefined;
      wake?.();
      const reader = activeReader;
      activeReader = undefined;
      passthroughReader = undefined;
      if (reader !== undefined) {
        void reader.cancel(reason).catch(() => {});
      }
    },
  });
}
