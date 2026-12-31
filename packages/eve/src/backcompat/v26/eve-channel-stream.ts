import { internalSession, type Session } from "#channel/session.js";
import { EVE_MESSAGE_STREAM_VERSION } from "#protocol/session-http.js";
import { isRunExpired, isRunMissing } from "#shared/run-errors.js";
import { v26LineStream } from "#backcompat/v26/history.js";
import { isV26Line } from "#backcompat/v26/lines.js";

const SESSION_VERSION_CHECK_TIMEOUT_MS = 5_000;
const CURRENT_SESSIONS_LIMIT = 10_000;
const currentSessions = new Set<string>();

export function rememberCurrentSession(sessionId: string): void {
  if (currentSessions.has(sessionId)) return;
  if (currentSessions.size >= CURRENT_SESSIONS_LIMIT) {
    const oldest = currentSessions.values().next();
    if (oldest.done !== true) currentSessions.delete(oldest.value);
  }
  currentSessions.add(sessionId);
}

export function isCurrentSessionKnown(sessionId: string): boolean {
  return currentSessions.has(sessionId);
}

export async function readStoredStreamVersion(session: Session): Promise<string | undefined> {
  const readVersion = internalSession(session).getStreamVersion;
  if (readVersion === undefined) return undefined;
  try {
    return await readVersion();
  } catch (error) {
    if (isRunMissing(error) || isRunExpired(error)) throw error;
    return undefined;
  }
}

export function startEarlierEveProbe(
  session: Session,
  hasFirstLine: boolean,
  knownStreamVersion?: Promise<string | undefined>,
): Promise<boolean> {
  const probe = startedOnEarlierEve(session, hasFirstLine, knownStreamVersion);
  probe.catch(() => {});
  return probe;
}

export interface OpenLinesOptions {
  readonly follow: boolean;
  readonly startIndex: number;
  readonly tailIndex?: Promise<number>;
}

export interface NegotiateStreamInput {
  readonly session: Session;
  readonly signal: AbortSignal;
  readonly follow: boolean;
  readonly from: number;
  readonly canPeekEarly: boolean;
  readonly earlierEve: Promise<boolean> | undefined;
  readonly early: Promise<ReadableStream<unknown>> | undefined;
  readonly tailIndex: number | undefined;
  readonly tailIndexPromise: Promise<number> | undefined;
  readonly streamVersion: string | undefined;
  readonly openLines: (options: OpenLinesOptions) => Promise<ReadableStream<unknown>>;
}

export interface NegotiatedStream {
  readonly lines: ReadableStream<unknown>;
  readonly boundedByTail: boolean;
}

export async function negotiateSessionStream(
  input: NegotiateStreamInput,
): Promise<NegotiatedStream> {
  const { session, signal, follow, from, early, tailIndexPromise } = input;
  const modern = async (): Promise<NegotiatedStream> => ({
    boundedByTail: true,
    lines: await (early ??
      input.openLines({
        follow,
        startIndex: from,
        ...(tailIndexPromise !== undefined && { tailIndex: tailIndexPromise }),
      })),
  });
  const legacy = async (peeked: ReadableStream<unknown> | undefined): Promise<NegotiatedStream> => {
    if (peeked !== undefined) {
      return { boundedByTail: true, lines: v26LineStream(peeked, from) };
    }
    void early?.then((opened) => opened.cancel()).catch(() => {});
    const live = follow && (await internalSession(session).hasRunnableOwner());
    const reopened = await input.openLines({
      follow: live,
      startIndex: 0,
      ...(tailIndexPromise !== undefined && !live && { tailIndex: tailIndexPromise }),
    });
    return {
      boundedByTail: !(follow && !live),
      lines: v26LineStream(reopened, from),
    };
  };

  if (!input.canPeekEarly) {
    const earlier = await input.earlierEve!;
    return earlier ? await legacy(undefined) : await modern();
  }

  if (currentSessions.has(session.id)) return await modern();
  if (input.streamVersion === EVE_MESSAGE_STREAM_VERSION) {
    rememberCurrentSession(session.id);
    return await modern();
  }
  if (input.tailIndex !== undefined && input.tailIndex < 0) return await modern();

  const opened = await early!;
  const peeked = await peekFirstLine(opened, signal);
  const lines = prependLine(peeked, peeked.reader);
  if (peeked.done) return { boundedByTail: true, lines };
  if (isV26Line(peeked.value)) return await legacy(lines);
  rememberCurrentSession(session.id);
  return { boundedByTail: true, lines };
}

async function peekFirstLine(
  stream: ReadableStream<unknown>,
  signal?: AbortSignal,
): Promise<{
  readonly done: boolean;
  readonly value?: unknown;
  readonly reader: ReadableStreamDefaultReader<unknown>;
}> {
  if (signal?.aborted) {
    void stream.cancel().catch(() => {});
    throw new Error("Session stream read was aborted.");
  }
  const reader = stream.getReader();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const read = reader.read();
  read.catch(() => {});
  let onAbort: (() => void) | undefined;
  const guard = new Promise<never>((_, reject) => {
    onAbort = () => reject(new Error("Session stream read was aborted."));
    signal?.addEventListener("abort", onAbort, { once: true });
    timer = setTimeout(
      () => reject(new Error("Timed out reading the session's first line.")),
      SESSION_VERSION_CHECK_TIMEOUT_MS,
    );
  });
  try {
    const result = await Promise.race([guard, read]);
    return { done: result.done, reader, value: result.value };
  } catch (error) {
    void reader.cancel().catch(() => {});
    throw error;
  } finally {
    clearTimeout(timer);
    if (onAbort !== undefined) signal?.removeEventListener("abort", onAbort);
  }
}

function prependLine(
  first: { readonly done: boolean; readonly value?: unknown },
  reader: ReadableStreamDefaultReader<unknown>,
): ReadableStream<unknown> {
  let sentFirst = first.done;
  return new ReadableStream<unknown>({
    async pull(controller) {
      if (!sentFirst) {
        sentFirst = true;
        controller.enqueue(first.value);
        return;
      }
      if (first.done) {
        controller.close();
        return;
      }
      const next = await reader.read();
      if (next.done) {
        controller.close();
        return;
      }
      controller.enqueue(next.value);
    },
    async cancel(reason) {
      await reader.cancel(reason).catch(() => {});
    },
  });
}

async function startedOnEarlierEve(
  session: Session,
  hasFirstLine: boolean,
  knownStreamVersion?: Promise<string | undefined>,
): Promise<boolean> {
  if (currentSessions.has(session.id)) return false;
  const version =
    knownStreamVersion !== undefined
      ? await knownStreamVersion
      : await readStoredStreamVersion(session);
  if (version === EVE_MESSAGE_STREAM_VERSION) {
    rememberCurrentSession(session.id);
    return false;
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  let reader: ReadableStreamDefaultReader<unknown> | undefined;
  let settled = false;
  const first = (async () => {
    const open = (follow: boolean) =>
      internalSession(session).getLineStream({ follow, startIndex: 0 });
    const lines = await (hasFirstLine
      ? open(true).catch((error: unknown) => {
          if (settled || isRunMissing(error) || isRunExpired(error)) throw error;
          return open(false);
        })
      : open(false));
    reader = lines.getReader();
    if (settled) {
      void reader.cancel().catch(() => {});
      return false;
    }
    const { done, value } = await reader.read();
    if (done) return false;
    if (isV26Line(value)) return true;
    rememberCurrentSession(session.id);
    return false;
  })();
  first.catch(() => {});
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new Error("Timed out reading the session's first line.")),
      SESSION_VERSION_CHECK_TIMEOUT_MS,
    );
  });
  try {
    return await Promise.race([first, timeout]);
  } finally {
    settled = true;
    clearTimeout(timer);
    void reader?.cancel().catch(() => {});
  }
}
