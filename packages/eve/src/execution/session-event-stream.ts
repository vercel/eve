import type { SessionStreamEvent } from "#protocol/session-event.js";
import { parseNdjsonStream } from "#execution/ndjson-stream.js";
import { sessionLineStore } from "#execution/hosts.js";
import { isRunNotFound } from "#shared/run-errors.js";
import type { SessionStreamTailInfo } from "#shared/session-line-store.js";
import { createEventReader } from "#protocol/session-lines.js";
import { createV26HistoryReader, type V26HistoryReader } from "#backcompat/v26/history.js";
import { isV26Line } from "#backcompat/v26/lines.js";
import { isStoredLine, type StoredLine } from "#protocol/session-events/envelope.js";

export interface SessionEventStreamOptions {
  readonly startIndex?: number;
  readonly follow?: boolean;
  readonly signal?: AbortSignal;
  readonly failedTail?: SessionStreamTailInfo | null;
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
  failedTail?: SessionStreamTailInfo | null,
): ReadableStream<SessionStreamEvent> {
  return sessionEventReadable(sessionId, { failedTail, signal, startIndex });
}

export function readSessionEventHistory(
  sessionId: string,
  startIndex?: number,
  signal?: AbortSignal,
  failedTail?: SessionStreamTailInfo | null,
): ReadableStream<SessionStreamEvent> {
  return sessionEventReadable(sessionId, { failedTail, follow: false, signal, startIndex });
}

function sessionEventReadable(
  sessionId: string,
  { signal, ...options }: SessionEventStreamOptions,
): ReadableStream<SessionStreamEvent> {
  const cancellation = new AbortController();
  const readSignal =
    signal === undefined ? cancellation.signal : AbortSignal.any([signal, cancellation.signal]);
  const events = streamSessionEvents(sessionId, { ...options, signal: readSignal });
  return new ReadableStream<SessionStreamEvent>({
    async pull(controller) {
      const next = await events.next();
      if (cancellation.signal.aborted) return;
      if (next.done) controller.close();
      else controller.enqueue(next.value);
    },
    async cancel() {
      cancellation.abort();
      await events.return(undefined);
    },
  });
}

export function readSessionRecordHistory(
  sessionId: string,
  startIndex?: number,
  knownTail?: Promise<number | SessionStreamTailInfo> | number | SessionStreamTailInfo,
): ReadableStream<unknown> {
  const requested = startIndex ?? 0;
  const eager = requested >= 0 ? readSessionRecords(sessionId, requested) : undefined;
  let reader: ReadableStreamDefaultReader<unknown> | undefined;
  let position = 0;
  let physicalTail = -1;
  let tailIndex = -1;
  let syntheticLine: SessionStreamTailInfo["syntheticSessionEnded"];
  let started = false;
  let cancelled = false;
  return new ReadableStream<unknown>({
    async start() {
      try {
        const resolved =
          knownTail !== undefined ? await knownTail : await readSessionStreamTailInfo(sessionId);
        if (typeof resolved === "number") {
          tailIndex = resolved;
          physicalTail = resolved;
        } else {
          tailIndex = resolved.tailIndex;
          syntheticLine = resolved.syntheticSessionEnded;
          physicalTail = syntheticLine !== undefined ? resolved.tailIndex - 1 : resolved.tailIndex;
        }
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
      if (position <= physicalTail) {
        reader = (eager ?? readSessionRecords(sessionId, position)).getReader();
      } else {
        void eager?.cancel().catch(() => {});
      }
    },
    async pull(controller) {
      if (reader !== undefined && position <= physicalTail) {
        const { done, value } = await reader.read();
        if (!done) {
          controller.enqueue(value);
          position += 1;
          return;
        }
      }
      if (syntheticLine !== undefined && position === tailIndex) {
        controller.enqueue(syntheticLine);
        position += 1;
        return;
      }
      controller.close();
      await reader?.cancel().catch(() => {});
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

export async function assertSessionHistoryReadable(
  sessionId: string,
): Promise<SessionStreamTailInfo | undefined> {
  const state = await sessionLineStore(sessionId).assertReadable(sessionId);
  return state ?? undefined;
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
  const { follow = true, signal } = options;
  if (signal?.aborted) return;
  const failedTail =
    options.failedTail === undefined
      ? await assertSessionHistoryReadable(sessionId).catch((error: unknown) => {
          if (isRunNotFound(error)) return undefined;
          throw error;
        })
      : (options.failedTail ?? undefined);
  if (signal?.aborted) return;
  const synthetic = failedTail?.syntheticSessionEnded;
  const effectiveFollow = failedTail !== undefined ? false : follow;
  const effectiveStartIndex =
    failedTail !== undefined && options.startIndex !== undefined && options.startIndex < 0
      ? Math.max(0, failedTail.tailIndex + 1 + options.startIndex)
      : options.startIndex;
  const physicalTail =
    failedTail === undefined
      ? undefined
      : synthetic !== undefined
        ? failedTail.tailIndex - 1
        : failedTail.tailIndex;
  const reader = createEventReader();
  let history: V26HistoryReader | undefined;
  let sawSessionEnded = false;
  if (physicalTail === undefined || (effectiveStartIndex ?? 0) <= physicalTail) {
    for await (const { line, position, record } of streamSessionLines(sessionId, {
      follow: effectiveFollow,
      signal,
      startIndex: effectiveStartIndex,
    })) {
      if (physicalTail !== undefined && position > physicalTail) break;
      if (history === undefined && isV26Line(record)) {
        history = createV26HistoryReader();
        if (position > 0) await readV26Prefix(history, sessionId, position, signal);
      }
      const read = history === undefined ? line : history.read(record, position);
      if (read !== undefined) {
        for (const event of reader.read(read, position)) {
          if (event.type === "session.ended") sawSessionEnded = true;
          yield event;
        }
      }
      if (physicalTail !== undefined && position >= physicalTail) break;
    }
  }
  if (
    synthetic !== undefined &&
    failedTail !== undefined &&
    !sawSessionEnded &&
    !signal?.aborted &&
    (effectiveStartIndex ?? 0) <= failedTail.tailIndex
  ) {
    yield* reader.read(synthetic, failedTail.tailIndex);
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
