import { SUBAGENT_SESSION_MARKER } from "#execution/core/sessions-port.js";
import { createEveSessionStreamRoutePath } from "#protocol/routes.js";
import type { SessionStreamEvent } from "#protocol/session-event.js";
import type { ChildSessionReader, SessionStreamOptions } from "#shared/session.js";

const MAX_DESCENDANT_LINEAGE_DEPTH = 16;

export interface ChildSessionReaderOptions {
  readonly parentSessionId: string;
}

interface ChildHop {
  readonly remoteStream?: true;
  readonly sessionId: string;
}

async function readStartedParentSessionId(
  openStream: (
    sessionId: string,
    options?: SessionStreamOptions,
  ) => AsyncIterable<SessionStreamEvent>,
  sessionId: string,
): Promise<string | undefined> {
  const iterable = openStream(sessionId, { follow: false, startIndex: 0 });
  const iterator = iterable[Symbol.asyncIterator]();
  try {
    for (let steps = 0; steps < 8; steps += 1) {
      const next = await iterator.next();
      if (next.done) return undefined;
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
): Promise<boolean> {
  const expectedLocalStream = createEveSessionStreamRoutePath(childSessionId);
  const iterable = openStream(parentSessionId, { follow: false });
  const iterator = iterable[Symbol.asyncIterator]();
  try {
    for (;;) {
      const next = await iterator.next();
      if (next.done) return false;
      if (
        next.value.type === "child.opened" &&
        next.value.data.sessionId === childSessionId &&
        next.value.data.stream === expectedLocalStream
      ) {
        return true;
      }
    }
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
): Promise<boolean> {
  if (!childSessionId || childSessionId === parentSessionId) return false;
  if (childSessionId.startsWith(`${parentSessionId}${SUBAGENT_SESSION_MARKER}`)) return true;
  const visited = new Set<string>([childSessionId]);
  let cursor: string | undefined = childSessionId;
  for (let depth = 0; depth < MAX_DESCENDANT_LINEAGE_DEPTH && cursor !== undefined; depth += 1) {
    const parentId = await readStartedParentSessionId(openStream, cursor);
    if (parentId === undefined) break;
    if (parentId === parentSessionId) return true;
    if (visited.has(parentId)) break;
    visited.add(parentId);
    cursor = parentId;
  }
  return await parentOpenedLocalChild(openStream, parentSessionId, childSessionId);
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
            for (let i = 0; i < chain.length - 1; i += 1) {
              const parentId = chain[i]!.sessionId;
              const nextChild = chain[i + 1]!;
              if (nextChild.remoteStream === true) {
                throw new Error(
                  `Unauthorized child session access: "${nextChild.sessionId}" is a remote child session and cannot be read from local storage.`,
                );
              }
              const ok = await isVerifiedLocalDescendant(openStream, parentId, nextChild.sessionId);
              if (!ok) {
                throw new Error(
                  `Unauthorized child session access: "${nextChild.sessionId}" is not a descendant of session "${parentId}".`,
                );
              }
            }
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
