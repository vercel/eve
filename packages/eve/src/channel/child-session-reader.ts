import { SUBAGENT_SESSION_MARKER } from "#execution/core/sessions-port.js";
import type { SessionStreamEvent } from "#protocol/session-event.js";
import type { ChildSessionReader, SessionStreamOptions } from "#shared/session.js";

const MAX_DESCENDANT_LINEAGE_DEPTH = 16;

export interface ChildSessionReaderOptions {
  readonly parentSessionId?: string;
  readonly readChildBinding?: (parentSessionId: string, childSessionId: string) => Promise<unknown>;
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

async function parentOpenedChild(
  openStream: (
    sessionId: string,
    options?: SessionStreamOptions,
  ) => AsyncIterable<SessionStreamEvent>,
  parentSessionId: string,
  childSessionId: string,
): Promise<boolean> {
  const iterable = openStream(parentSessionId, { follow: false });
  const iterator = iterable[Symbol.asyncIterator]();
  try {
    for (;;) {
      const next = await iterator.next();
      if (next.done) return false;
      if (next.value.type === "child.opened" && next.value.data.sessionId === childSessionId) {
        return true;
      }
    }
  } catch {
    return false;
  } finally {
    await iterator.return?.().catch(() => undefined);
  }
}

async function isVerifiedDescendant(
  openStream: (
    sessionId: string,
    options?: SessionStreamOptions,
  ) => AsyncIterable<SessionStreamEvent>,
  parentSessionId: string,
  childSessionId: string,
  readChildBinding?: (parentSessionId: string, childSessionId: string) => Promise<unknown>,
): Promise<boolean> {
  if (!childSessionId || childSessionId === parentSessionId) return false;
  if (childSessionId.startsWith(`${parentSessionId}${SUBAGENT_SESSION_MARKER}`)) return true;
  if (
    readChildBinding !== undefined &&
    (await readChildBinding(parentSessionId, childSessionId)) !== undefined
  ) {
    return true;
  }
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
  return await parentOpenedChild(openStream, parentSessionId, childSessionId);
}

export function createChildSessionReader(
  openStream: (
    sessionId: string,
    options?: SessionStreamOptions,
  ) => AsyncIterable<SessionStreamEvent>,
  options?: ChildSessionReaderOptions,
): (target: { readonly data: { readonly sessionId: string } } | string) => ChildSessionReader {
  const makeReader = (
    ancestors: readonly string[],
  ): ((
    target: { readonly data: { readonly sessionId: string } } | string,
  ) => ChildSessionReader) => {
    const readerOf = (
      target: { readonly data: { readonly sessionId: string } } | string,
    ): ChildSessionReader => {
      const childId = typeof target === "string" ? target : target.data.sessionId;
      const chain = ancestors.length > 0 ? [...ancestors, childId] : [];
      return {
        agent: makeReader(chain),
        id: childId,
        stream(streamOptions) {
          if (chain.length < 2) return openStream(childId, streamOptions);
          return (async function* () {
            for (let i = 0; i < chain.length - 1; i += 1) {
              const parentId = chain[i]!;
              const nextChildId = chain[i + 1]!;
              const ok = await isVerifiedDescendant(
                openStream,
                parentId,
                nextChildId,
                options?.readChildBinding,
              );
              if (!ok) {
                throw new Error(
                  `Unauthorized child session access: "${nextChildId}" is not a descendant of session "${parentId}".`,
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
  return makeReader(options?.parentSessionId !== undefined ? [options.parentSessionId] : []);
}
