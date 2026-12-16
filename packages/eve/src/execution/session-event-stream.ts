import type { SessionStreamEvent } from "#protocol/session-event.js";
import { parseNdjsonStream } from "#execution/ndjson-stream.js";
import { sessionLineStore } from "#execution/hosts.js";
import type {
  SessionStreamTailInfo,
  SessionStreamTerminalState,
} from "#shared/session-line-store.js";
import { createEventReader } from "#protocol/session-lines.js";
import { createV26HistoryReader, type V26HistoryReader } from "#backcompat/v26/history.js";
import { isV26Line } from "#backcompat/v26/lines.js";
import {
  isStoredLine,
  type CommitLine,
  type StoredLine,
} from "#protocol/session-events/envelope.js";
import { syntheticSessionEndedLine } from "#harness/session-machine/deliveries.js";
import type { SessionEnded } from "#protocol/session-events/families/session.js";

export interface SessionEventStreamOptions {
  readonly startIndex?: number;
  readonly follow?: boolean;
  readonly signal?: AbortSignal;
  readonly terminalState?: SessionStreamTerminalState;
}

export interface PositionedLine {
  readonly position: number;
  readonly line: StoredLine | undefined;
  readonly record: unknown;
}

interface TerminalStreamState {
  readonly physicalTail: number;
  readonly syntheticLine?: CommitLine<SessionEnded>;
}

function readPhysicalRecords(sessionId: string, startIndex?: number): ReadableStream<unknown> {
  return parseNdjsonStream<unknown>(() =>
    sessionLineStore(sessionId).readable(sessionId, startIndex),
  );
}

function recordEndsSession(value: unknown): boolean {
  if (isStoredLine(value)) {
    return (
      "facts" in value &&
      value.facts.some(
        (fact) =>
          fact !== null &&
          typeof fact === "object" &&
          (fact as { readonly type?: unknown }).type === "session.ended",
      )
    );
  }
  return (
    value !== null &&
    typeof value === "object" &&
    (value as { readonly type?: unknown }).type === "session.ended"
  );
}

async function tailRecordEndsSession(sessionId: string, physicalTail: number): Promise<boolean> {
  const reader = readPhysicalRecords(sessionId, physicalTail).getReader();
  try {
    const { done, value } = await reader.read();
    if (done) return false;
    return recordEndsSession(value);
  } catch {
    return false;
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

async function resolveTerminalStreamState(
  sessionId: string,
  options: {
    readonly physicalTail?: number;
    readonly terminalState?: SessionStreamTerminalState;
  } = {},
): Promise<TerminalStreamState | undefined> {
  const store = sessionLineStore(sessionId);
  const terminal =
    options.terminalState ??
    (store.terminalState === undefined ? undefined : await store.terminalState(sessionId));
  if (terminal === undefined) return undefined;
  let physicalTail = options.physicalTail;
  if (physicalTail === undefined) {
    try {
      physicalTail = await store.tail(sessionId);
    } catch {
      physicalTail = -1;
    }
  }
  const alreadyEnded = physicalTail >= 0 && (await tailRecordEndsSession(sessionId, physicalTail));
  return {
    physicalTail,
    ...(!alreadyEnded && { syntheticLine: syntheticSessionEndedLine(terminal) }),
  };
}

export function readSessionRecords(
  sessionId: string,
  startIndex?: number,
): ReadableStream<unknown> {
  return readPhysicalRecords(sessionId, startIndex);
}

export function withSyntheticSessionEnd(
  sessionId: string,
  records: ReadableStream<unknown>,
  options: {
    readonly startIndex?: number;
    readonly terminalState?: SessionStreamTerminalState;
  } = {},
): ReadableStream<unknown> {
  const store = sessionLineStore(sessionId);
  if (store.terminalState === undefined && options.terminalState === undefined) {
    return records;
  }
  const requested = options.startIndex ?? 0;
  let initialized = false;
  let cancelled = false;
  let sawSessionEnded = false;
  let position = requested;
  let terminal: TerminalStreamState | undefined;
  let reader: ReadableStreamDefaultReader<unknown> | undefined;

  return new ReadableStream<unknown>({
    async pull(controller) {
      if (!initialized) {
        initialized = true;
        if (options.terminalState !== undefined) {
          terminal = await resolveTerminalStreamState(sessionId, {
            terminalState: options.terminalState,
          });
          if (cancelled) {
            await records.cancel().catch(() => {});
            return;
          }
        }
        if (terminal !== undefined) {
          const effectiveTail =
            terminal.syntheticLine !== undefined
              ? terminal.physicalTail + 1
              : terminal.physicalTail;
          position = requested < 0 ? Math.max(0, effectiveTail + 1 + requested) : requested;
          if (position <= terminal.physicalTail) {
            reader =
              requested >= 0
                ? records.getReader()
                : (void records.cancel().catch(() => {}),
                  readPhysicalRecords(sessionId, position).getReader());
          } else {
            await records.cancel().catch(() => {});
          }
        } else {
          reader = records.getReader();
        }
      }

      if (reader !== undefined) {
        const { done, value } = await reader.read();
        if (cancelled) return;
        if (!done) {
          if (recordEndsSession(value)) sawSessionEnded = true;
          controller.enqueue(value);
          position += 1;
          if (terminal !== undefined && position > terminal.physicalTail) {
            const active = reader;
            reader = undefined;
            await active.cancel().catch(() => {});
            active.releaseLock();
          }
          return;
        }
        reader.releaseLock();
        reader = undefined;
      }

      if (terminal === undefined && !sawSessionEnded) {
        terminal = await resolveTerminalStreamState(sessionId);
        if (cancelled) return;
      }

      const syntheticPosition = terminal === undefined ? -1 : terminal.physicalTail + 1;
      if (
        terminal?.syntheticLine !== undefined &&
        !sawSessionEnded &&
        position <= syntheticPosition &&
        requested <= syntheticPosition
      ) {
        sawSessionEnded = true;
        controller.enqueue(terminal.syntheticLine);
        position = syntheticPosition + 1;
        return;
      }
      controller.close();
    },
    async cancel() {
      cancelled = true;
      if (reader !== undefined) {
        const active = reader;
        reader = undefined;
        await active.cancel().catch(() => {});
        active.releaseLock();
      } else if (!initialized) {
        await records.cancel().catch(() => {});
      }
    },
  });
}

export function readSessionEventStream(
  sessionId: string,
  startIndex?: number,
  signal?: AbortSignal,
  terminalState?: SessionStreamTerminalState,
): ReadableStream<SessionStreamEvent> {
  return sessionEventReadable(sessionId, { signal, startIndex, terminalState });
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
  knownTail?: Promise<number | SessionStreamTailInfo> | number | SessionStreamTailInfo,
): ReadableStream<unknown> {
  const requested = startIndex ?? 0;
  const eager = requested >= 0 ? readPhysicalRecords(sessionId, requested) : undefined;
  let reader: ReadableStreamDefaultReader<unknown> | undefined;
  let position = 0;
  let physicalTail = -1;
  let tailIndex = -1;
  let syntheticLine: CommitLine<SessionEnded> | undefined;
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
        reader = (eager ?? readPhysicalRecords(sessionId, position)).getReader();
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
          if (position > physicalTail) {
            const active = reader;
            reader = undefined;
            await active.cancel().catch(() => {});
            active.releaseLock();
          }
          return;
        }
        reader.releaseLock();
        reader = undefined;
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
        const active = reader;
        reader = undefined;
        await active.cancel().catch(() => {});
        active.releaseLock();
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
  const info =
    store.tailInfo !== undefined
      ? await store.tailInfo(sessionId)
      : {
          streamVersion: await store.streamVersion?.(sessionId),
          tailIndex: await store.tail(sessionId),
        };
  if (info.terminalState === undefined) return info;
  const terminal = await resolveTerminalStreamState(sessionId, {
    physicalTail: info.tailIndex,
    terminalState: info.terminalState,
  });
  if (terminal?.syntheticLine === undefined) return info;
  return {
    streamVersion: info.streamVersion,
    syntheticSessionEnded: terminal.syntheticLine,
    tailIndex: terminal.physicalTail + 1,
    terminalState: info.terminalState,
  };
}

export async function assertSessionHistoryReadable(
  sessionId: string,
): Promise<SessionStreamTerminalState | undefined> {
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

  const reader = readPhysicalRecords(sessionId, startIndex).getReader();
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
  const reader = createEventReader();
  let history: V26HistoryReader | undefined;
  let sawSessionEnded = false;
  let lastPosition: number | undefined;
  const initialTerminal =
    options.terminalState !== undefined
      ? await resolveTerminalStreamState(sessionId, { terminalState: options.terminalState })
      : await resolveTerminalStreamState(sessionId);
  if (signal?.aborted) return;
  const effectiveFollow = initialTerminal !== undefined ? false : follow;
  let effectiveStartIndex = options.startIndex;
  if (
    initialTerminal !== undefined &&
    effectiveStartIndex !== undefined &&
    effectiveStartIndex < 0
  ) {
    const effectiveTail =
      initialTerminal.syntheticLine !== undefined
        ? initialTerminal.physicalTail + 1
        : initialTerminal.physicalTail;
    effectiveStartIndex = Math.max(0, effectiveTail + 1 + effectiveStartIndex);
  }
  for await (const { line, position, record } of streamSessionLines(sessionId, {
    follow: effectiveFollow,
    signal,
    startIndex: effectiveStartIndex,
  })) {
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
    lastPosition = position;
  }
  if (sawSessionEnded || signal?.aborted) return;
  const terminal = initialTerminal ?? (await resolveTerminalStreamState(sessionId));
  if (terminal?.syntheticLine === undefined || signal?.aborted) return;
  const syntheticPosition = terminal.physicalTail + 1;
  const startIndex = effectiveStartIndex ?? 0;
  if (startIndex > syntheticPosition) return;
  if (lastPosition !== undefined && lastPosition >= syntheticPosition) return;
  yield* reader.read(terminal.syntheticLine, syntheticPosition);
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
