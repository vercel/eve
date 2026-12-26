import type { SessionStreamEvent } from "#protocol/session-event.js";
import { parseNdjsonStream } from "#execution/ndjson-stream.js";
import { sessionLineStore } from "#execution/hosts.js";
import type { SessionStreamTailInfo } from "#shared/session-line-store.js";
import { createEventReader } from "#protocol/session-lines.js";
import { createV26HistoryReader, type V26HistoryReader } from "#backcompat/v26/history.js";
import { isV26Line } from "#backcompat/v26/lines.js";
import { isStoredLine, type StoredLine } from "#protocol/session-events/envelope.js";
import { readActiveTurnFromStream } from "#execution/active-turn-tail.js";
import { IDLE_ACTIVE_TURN, type ActiveTurnSnapshot } from "#shared/active-turn.js";
import { isRunExpired, isRunInactive } from "#shared/run-errors.js";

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

export async function readSessionStreamVersion(sessionId: string): Promise<string | undefined> {
  return await sessionLineStore(sessionId).streamVersion?.(sessionId);
}

export async function readSessionActiveTurn(sessionId: string): Promise<ActiveTurnSnapshot> {
  try {
    return await readActiveTurnFromStream({
      getTailInfo: () => readSessionStreamTailInfo(sessionId),
      async readLines(startIndex, tailIndex) {
        if (startIndex > tailIndex) return [];
        let history: V26HistoryReader | undefined;
        let fallbackV26TurnId: string | undefined;
        const lines: StoredLine[] = [];
        const reader = readSessionRecords(sessionId, startIndex).getReader();
        try {
          let position = startIndex;
          while (position <= tailIndex) {
            const { done, value } = await reader.read();
            if (done) break;
            const v26 = isV26Line(value);
            if (history === undefined && v26) {
              history = createV26HistoryReader();
            }
            const line =
              history === undefined
                ? isStoredLine(value)
                  ? value
                  : undefined
                : history.read(value, position);
            if (line !== undefined) {
              lines.push(line);
              fallbackV26TurnId = undefined;
            } else if (v26) {
              const record = value as {
                readonly data?: Record<string, unknown>;
                readonly type?: unknown;
              };
              const type = record.type;
              if (
                type === "turn.completed" ||
                type === "turn.cancelled" ||
                type === "turn.failed" ||
                type === "session.completed" ||
                type === "session.failed"
              ) {
                fallbackV26TurnId = undefined;
              } else if (
                typeof record.data?.turnId === "string" &&
                type !== "session.started" &&
                type !== "session.waiting" &&
                type !== "context.cleared"
              ) {
                fallbackV26TurnId = record.data.turnId;
              }
            }
            position += 1;
          }
        } finally {
          await reader.cancel().catch(() => {});
          reader.releaseLock();
        }
        if (lines.length === 0 && fallbackV26TurnId !== undefined) {
          lines.push({
            progress: {
              data: { delta: "", partId: "v26_tail" },
              scope: { turnId: fallbackV26TurnId },
              type: "content.delta",
            },
          });
        }
        return lines;
      },
    });
  } catch (error) {
    if (isRunInactive(error) || isRunExpired(error)) {
      return IDLE_ACTIVE_TURN;
    }
    throw error;
  }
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
