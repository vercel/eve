import { SUBAGENT_SESSION_MARKER } from "#execution/core/sessions-port.js";
import { createEveSessionStreamRoutePath } from "#protocol/routes.js";
import type { SessionStreamEvent } from "#protocol/session-event.js";
import type { ChildSessionReader, SessionStreamOptions } from "#shared/session.js";

const MAX_DESCENDANT_LINEAGE_DEPTH = 16;
const MAX_PARENT_HISTORY_EVENTS = 1_024;

export interface ChildSessionReaderOptions {
  readonly parentSessionId: string;
}

interface ChildHop {
  readonly remoteStream?: true;
  readonly sessionId: string;
}

async function nextWithSignal<T>(
  iterator: AsyncIterator<T>,
  signal: AbortSignal | undefined,
): Promise<IteratorResult<T>> {
  if (signal === undefined) return await iterator.next();
  if (signal.aborted) return { done: true, value: undefined };
  let onAbort: (() => void) | undefined;
  const aborted = new Promise<IteratorResult<T>>((resolve) => {
    onAbort = () => resolve({ done: true, value: undefined });
    signal.addEventListener("abort", onAbort, { once: true });
  });
  const pending = iterator.next();
  pending.catch(() => undefined);
  try {
    return await Promise.race([pending, aborted]);
  } finally {
    if (onAbort !== undefined) signal.removeEventListener("abort", onAbort);
  }
}

async function readStartedParentSessionId(
  openStream: (
    sessionId: string,
    options?: SessionStreamOptions,
  ) => AsyncIterable<SessionStreamEvent>,
  sessionId: string,
  signal: AbortSignal | undefined,
): Promise<string | undefined> {
  if (signal?.aborted) return undefined;
  const iterable = openStream(sessionId, {
    follow: false,
    startIndex: 0,
    ...(signal !== undefined && { signal }),
  });
  const iterator = iterable[Symbol.asyncIterator]();
  try {
    for (let steps = 0; steps < 8; steps += 1) {
      const next = await nextWithSignal(iterator, signal);
      if (next.done || signal?.aborted) return undefined;
      if (next.value.type === "session.started") {
        return next.value.data.parent?.sessionId;
      }
    }
    return undefined;
  } catch {
    return undefined;
  } finally {
    await iterator.return?.().catch(() => undefined);
  }
}

async function parentOpenedLocalChild(
  openStream: (
    sessionId: string,
    options?: SessionStreamOptions,
  ) => AsyncIterable<SessionStreamEvent>,
  parentSessionId: string,
  childSessionId: string,
  signal: AbortSignal | undefined,
): Promise<boolean> {
  if (signal?.aborted) return false;
  const expectedLocalStream = createEveSessionStreamRoutePath(childSessionId);
  const iterable = openStream(parentSessionId, {
    follow: false,
    ...(signal !== undefined && { signal }),
  });
  const iterator = iterable[Symbol.asyncIterator]();
  try {
    for (let scanned = 0; scanned < MAX_PARENT_HISTORY_EVENTS; scanned += 1) {
      const next = await nextWithSignal(iterator, signal);
      if (next.done || signal?.aborted) return false;
      if (
        next.value.type === "child.opened" &&
        next.value.data.sessionId === childSessionId &&
        next.value.data.stream === expectedLocalStream
      ) {
        return true;
      }
    }
    return false;
  } catch {
    return false;
  } finally {
    await iterator.return?.().catch(() => undefined);
  }
}

async function isVerifiedLocalDescendant(
  openStream: (
    sessionId: string,
    options?: SessionStreamOptions,
  ) => AsyncIterable<SessionStreamEvent>,
  parentSessionId: string,
  childSessionId: string,
  signal: AbortSignal | undefined,
): Promise<boolean> {
  if (signal?.aborted) return false;
  if (!childSessionId || childSessionId === parentSessionId) return false;
  if (childSessionId.startsWith(`${parentSessionId}${SUBAGENT_SESSION_MARKER}`)) return true;
  const visited = new Set<string>([childSessionId]);
  let cursor: string | undefined = childSessionId;
  for (let depth = 0; depth < MAX_DESCENDANT_LINEAGE_DEPTH && cursor !== undefined; depth += 1) {
    if (signal?.aborted) return false;
    const parentId = await readStartedParentSessionId(openStream, cursor, signal);
    if (parentId === undefined) break;
    if (parentId === parentSessionId) return true;
    if (visited.has(parentId)) break;
    visited.add(parentId);
    cursor = parentId;
  }
  if (signal?.aborted) return false;
  return await parentOpenedLocalChild(openStream, parentSessionId, childSessionId, signal);
}

function targetStreamPath(
  target: { readonly data: { readonly sessionId: string } } | string,
): string | undefined {
  if (typeof target === "string") return undefined;
  const data = target.data as { readonly sessionId: string; readonly stream?: unknown };
  return typeof data.stream === "string" ? data.stream : undefined;
}

export function createChildSessionReader(
  openStream: (
    sessionId: string,
    options?: SessionStreamOptions,
  ) => AsyncIterable<SessionStreamEvent>,
  options: ChildSessionReaderOptions,
): (target: { readonly data: { readonly sessionId: string } } | string) => ChildSessionReader {
  const makeReader = (
    ancestors: readonly ChildHop[],
  ): ((
    target: { readonly data: { readonly sessionId: string } } | string,
  ) => ChildSessionReader) => {
    const readerOf = (
      target: { readonly data: { readonly sessionId: string } } | string,
    ): ChildSessionReader => {
      const childId = typeof target === "string" ? target : target.data.sessionId;
      const streamPath = targetStreamPath(target);
      const isRemote =
        streamPath !== undefined && streamPath !== createEveSessionStreamRoutePath(childId);
      const chain: readonly ChildHop[] = [
        ...ancestors,
        isRemote ? { remoteStream: true, sessionId: childId } : { sessionId: childId },
      ];
      return {
        agent: makeReader(chain),
        id: childId,
        stream(streamOptions) {
          return (async function* () {
            const signal = streamOptions?.signal;
            if (signal?.aborted) return;
            for (let i = 0; i < chain.length - 1; i += 1) {
              const parentId = chain[i]!.sessionId;
              const nextChild = chain[i + 1]!;
              if (nextChild.remoteStream === true) {
                throw new Error(
                  `Unauthorized child session access: "${nextChild.sessionId}" is a remote child session and cannot be read from local storage.`,
                );
              }
              const ok = await isVerifiedLocalDescendant(
                openStream,
                parentId,
                nextChild.sessionId,
                signal,
              );
              if (signal?.aborted) return;
              if (!ok) {
                throw new Error(
                  `Unauthorized child session access: "${nextChild.sessionId}" is not a descendant of session "${parentId}".`,
                );
              }
            }
            if (signal?.aborted) return;
            for await (const event of openStream(childId, streamOptions)) {
              yield event;
            }
          })();
        },
      };
    };
    return readerOf;
  };
  return makeReader([{ sessionId: options.parentSessionId }]);
}
