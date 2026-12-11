import type { SessionStreamEvent } from "#protocol/session-event.js";
import { parseNdjsonStream } from "#execution/ndjson-stream.js";
import { sessionLineStore } from "#execution/hosts.js";
import type { SessionStreamTailInfo } from "#shared/session-line-store.js";
import { createEventReader } from "#protocol/session-lines.js";
import { createV26HistoryReader, type V26HistoryReader } from "#backcompat/v26/history.js";
import { isV26Line } from "#backcompat/v26/lines.js";
import { isStoredLine, type StoredLine } from "#protocol/session-events/envelope.js";

export interface SessionEventStreamOptions {
  readonly startIndex?: number;
  readonly follow?: boolean;
  readonly signal?: AbortSignal;
}

export interface PositionedLine {
  readonly position: number;
  readonly line: StoredLine | undefined;
  readonly record: unknown;
}

export function readSessionRecords(
  sessionId: string,
  startIndex?: number,
): ReadableStream<unknown> {
  return parseNdjsonStream<unknown>(() =>
    sessionLineStore(sessionId).readable(sessionId, startIndex),
  );
}

export function readSessionEventStream(
  sessionId: string,
  startIndex?: number,
  signal?: AbortSignal,
): ReadableStream<SessionStreamEvent> {
  return sessionEventReadable(sessionId, { startIndex, signal });
}

export function readSessionEventHistory(
  sessionId: string,
  startIndex?: number,
  signal?: AbortSignal,
): ReadableStream<SessionStreamEvent> {
  return sessionEventReadable(sessionId, { follow: false, startIndex, signal });
}

function sessionEventReadable(
  sessionId: string,
  { follow = true, signal, startIndex: requestedStartIndex = 0 }: SessionEventStreamOptions,
): ReadableStream<SessionStreamEvent> {
  const decoder = new TextDecoder();
  const eventReader = createEventReader();
  let history: V26HistoryReader | undefined;
  let byteReader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  let buffer = "";
  let position = 0;
  let tailIndex: number | undefined;
  let initialized = false;
  let cancelled = false;
  const onAbort = () => {
    cancelled = true;
    void byteReader?.cancel(signal?.reason).catch(() => {});
  };

  const cleanup = async (): Promise<void> => {
    signal?.removeEventListener("abort", onAbort);
    const active = byteReader;
    byteReader = undefined;
    if (active !== undefined) {
      await active.cancel().catch(() => {});
      active.releaseLock();
    }
  };

  const emitStored = (
    record: unknown,
    controller: ReadableStreamDefaultController<SessionStreamEvent>,
  ): "done" | "enqueued" | "none" => {
    const read =
      history === undefined
        ? isStoredLine(record)
          ? record
          : undefined
        : history.read(record, position);
    let enqueued = false;
    if (read !== undefined) {
      for (const event of eventReader.read(read, position)) {
        controller.enqueue(event);
        enqueued = true;
      }
    }
    const done = !follow && tailIndex !== undefined && position >= tailIndex;
    position += 1;
    return done ? "done" : enqueued ? "enqueued" : "none";
  };

  return new ReadableStream<SessionStreamEvent>({
    async pull(controller) {
      try {
        if (!initialized) {
          initialized = true;
          if (cancelled || signal?.aborted) {
            controller.close();
            return;
          }
          let startIndex = requestedStartIndex;
          if (!follow || requestedStartIndex < 0) {
            tailIndex = await readSessionStreamTailIndex(sessionId);
            if (cancelled || signal?.aborted) {
              controller.close();
              return;
            }
            if (requestedStartIndex < 0)
              startIndex = Math.max(0, tailIndex + 1 + requestedStartIndex);
          }
          if (!follow && tailIndex !== undefined && startIndex > tailIndex) {
            controller.close();
            return;
          }
          position = startIndex;
          byteReader = sessionLineStore(sessionId).readable(sessionId, startIndex).getReader();
          signal?.addEventListener("abort", onAbort, { once: true });
        }

        while (!cancelled && !signal?.aborted) {
          const active = byteReader;
          if (active === undefined) return;
          const { done, value } = await active.read();
          if (cancelled || signal?.aborted) {
            controller.close();
            await cleanup();
            return;
          }
          if (done) {
            buffer += decoder.decode();
            const trimmed = buffer.trim();
            buffer = "";
            if (trimmed.length > 0) {
              const record: unknown = JSON.parse(trimmed);
              if (history === undefined && isV26Line(record)) {
                history = createV26HistoryReader();
                if (position > 0) await readV26Prefix(history, sessionId, position, signal);
              }
              if (!cancelled && !signal?.aborted) emitStored(record, controller);
            }
            if (byteReader !== undefined) {
              controller.close();
              await cleanup();
            }
            return;
          }

          buffer += decoder.decode(value, { stream: true });
          let start = 0;
          let enqueued = false;
          for (
            let newlineIndex = buffer.indexOf("\n", start);
            newlineIndex !== -1;
            newlineIndex = buffer.indexOf("\n", start)
          ) {
            const trimmed = buffer.slice(start, newlineIndex).trim();
            start = newlineIndex + 1;
            if (trimmed.length === 0) continue;
            const record: unknown = JSON.parse(trimmed);
            if (history === undefined && isV26Line(record)) {
              history = createV26HistoryReader();
              if (position > 0) await readV26Prefix(history, sessionId, position, signal);
              if (cancelled || signal?.aborted) {
                controller.close();
                await cleanup();
                return;
              }
            }
            const status = emitStored(record, controller);
            if (status === "done") {
              controller.close();
              await cleanup();
              return;
            }
            if (status === "enqueued") enqueued = true;
          }
          if (start > 0) buffer = buffer.slice(start);
          if (enqueued) return;
        }
        controller.close();
        await cleanup();
      } catch (error) {
        if (cancelled) return;
        await cleanup();
        controller.error(error);
      }
    },
    async cancel() {
      cancelled = true;
      await cleanup();
    },
  });
}

export function readSessionRecordHistory(
  sessionId: string,
  startIndex?: number,
  knownTailIndex?: Promise<number> | number,
): ReadableStream<unknown> {
  const requested = startIndex ?? 0;
  const eager = requested >= 0 ? readSessionRecords(sessionId, requested) : undefined;
  let reader: ReadableStreamDefaultReader<unknown> | undefined;
  let position = 0;
  let tailIndex = -1;
  let started = false;
  let cancelled = false;
  return new ReadableStream<unknown>({
    async start() {
      try {
        tailIndex = await (knownTailIndex ?? readSessionStreamTailIndex(sessionId));
        started = true;
      } catch (error) {
        started = true;
        void eager?.cancel().catch(() => {});
        throw error;
      }
      if (cancelled) {
        void eager?.cancel().catch(() => {});
        return;
      }
      position = requested < 0 ? Math.max(0, tailIndex + 1 + requested) : requested;
      if (position <= tailIndex) {
        reader = (eager ?? readSessionRecords(sessionId, position)).getReader();
      } else {
        void eager?.cancel().catch(() => {});
      }
    },
    async pull(controller) {
      if (reader === undefined || position > tailIndex) {
        controller.close();
        await reader?.cancel().catch(() => {});
        return;
      }
      const { done, value } = await reader.read();
      if (done) {
        controller.close();
        return;
      }
      controller.enqueue(value);
      position += 1;
    },
    async cancel() {
      cancelled = true;
      if (reader !== undefined) {
        await reader.cancel().catch(() => {});
      } else if (!started) {
        await eager?.cancel().catch(() => {});
      }
    },
  });
}

export async function readSessionStreamTailIndex(sessionId: string): Promise<number> {
  return await sessionLineStore(sessionId).tail(sessionId);
}

export async function readSessionStreamTailInfo(sessionId: string): Promise<SessionStreamTailInfo> {
  const store = sessionLineStore(sessionId);
  if (store.tailInfo !== undefined) return await store.tailInfo(sessionId);
  const [tailIndex, streamVersion] = await Promise.all([
    store.tail(sessionId),
    store.streamVersion?.(sessionId),
  ]);
  return { streamVersion, tailIndex };
}

export async function assertSessionHistoryReadable(sessionId: string): Promise<void> {
  await sessionLineStore(sessionId).assertReadable(sessionId);
}

export async function readSessionStreamVersion(sessionId: string): Promise<string | undefined> {
  return await sessionLineStore(sessionId).streamVersion?.(sessionId);
}

export async function* streamSessionLines(
  sessionId: string,
  options: SessionEventStreamOptions = {},
): AsyncGenerator<PositionedLine, void, undefined> {
  const { follow = true, signal } = options;
  const requestedStartIndex = options.startIndex ?? 0;
  if (signal?.aborted) return;

  let tailIndex: number | undefined;
  let startIndex = requestedStartIndex;
  if (!follow || requestedStartIndex < 0) {
    tailIndex = await readSessionStreamTailIndex(sessionId);
    if (signal?.aborted) return;
    if (requestedStartIndex < 0) startIndex = Math.max(0, tailIndex + 1 + requestedStartIndex);
  }
  if (!follow && tailIndex !== undefined && startIndex > tailIndex) return;

  const reader = readSessionRecords(sessionId, startIndex).getReader();
  const cancel = () => void reader.cancel(signal?.reason).catch(() => {});
  signal?.addEventListener("abort", cancel, { once: true });
  try {
    let position = startIndex;
    while (!signal?.aborted) {
      const { done, value } = await reader.read();
      if (done) return;
      yield { line: isStoredLine(value) ? value : undefined, position, record: value };
      if (!follow && tailIndex !== undefined && position >= tailIndex) return;
      position += 1;
    }
  } finally {
    signal?.removeEventListener("abort", cancel);
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

export async function* streamSessionEvents(
  sessionId: string,
  options: SessionEventStreamOptions = {},
): AsyncGenerator<SessionStreamEvent, void, undefined> {
  const reader = createEventReader();
  let history: V26HistoryReader | undefined;
  for await (const { line, position, record } of streamSessionLines(sessionId, options)) {
    if (history === undefined && isV26Line(record)) {
      history = createV26HistoryReader();
      if (position > 0) await readV26Prefix(history, sessionId, position, options.signal);
    }
    const read = history === undefined ? line : history.read(record, position);
    if (read !== undefined) yield* reader.read(read, position);
  }
}

async function readV26Prefix(
  history: V26HistoryReader,
  sessionId: string,
  end: number,
  signal: AbortSignal | undefined,
): Promise<void> {
  for await (const { position, record } of streamSessionLines(sessionId, {
    follow: false,
    signal,
    startIndex: 0,
  })) {
    if (position >= end) return;
    history.read(record, position);
  }
}
