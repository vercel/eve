import type { Runtime } from "#channel/types.js";
import type { SessionStreamEvent } from "#protocol/session-event.js";
import { isProgressType } from "#protocol/session-events/catalog.js";

const MAX_TRACKED_ENTRIES = 10_000;

interface RuntimeStreamCursors {
  readonly bySession: Map<string, number>;
  readonly byContinuation: Map<string, string>;
}

const cursorsByRuntime = new WeakMap<Runtime, RuntimeStreamCursors>();
const receiptOnlyOptions = new WeakSet<object>();

function cursorsOf(runtime: Runtime): RuntimeStreamCursors {
  let cursors = cursorsByRuntime.get(runtime);
  if (cursors === undefined) {
    cursors = {
      byContinuation: new Map(),
      bySession: new Map(),
    };
    cursorsByRuntime.set(runtime, cursors);
  }
  return cursors;
}

function setBounded<V>(map: Map<string, V>, key: string, value: V): void {
  map.delete(key);
  if (map.size >= MAX_TRACKED_ENTRIES) {
    const oldest = map.keys().next();
    if (oldest.done !== true) map.delete(oldest.value);
  }
  map.set(key, value);
}

export function observedStreamIndex(runtime: Runtime, sessionId: string): number | undefined {
  return cursorsByRuntime.get(runtime)?.bySession.get(sessionId);
}

export function markFreshSession(runtime: Runtime, sessionId: string): void {
  const { bySession } = cursorsOf(runtime);
  if (!bySession.has(sessionId)) setBounded(bySession, sessionId, 0);
}

export function advanceObservedStreamIndex(
  runtime: Runtime,
  sessionId: string,
  nextIndex: number,
): void {
  if (!Number.isSafeInteger(nextIndex) || nextIndex <= 0) return;
  const { bySession } = cursorsOf(runtime);
  const current = bySession.get(sessionId) ?? 0;
  if (nextIndex > current) setBounded(bySession, sessionId, nextIndex);
}

export function observeStreamEvent(
  runtime: Runtime,
  sessionId: string,
  event: SessionStreamEvent,
): void {
  if (event.meta?.endOfLine !== true || isProgressType(event.type)) return;
  advanceObservedStreamIndex(runtime, sessionId, event.meta.position.line + 1);
}

export async function probeStreamStartIndex(
  runtime: Runtime,
  sessionId: string,
): Promise<number | undefined> {
  const cached = observedStreamIndex(runtime, sessionId);
  if (cached !== undefined) return cached > 0 ? cached : undefined;
  try {
    const tail = await runtime.getStreamTailIndex(sessionId);
    if (typeof tail === "number" && Number.isSafeInteger(tail) && tail >= 0) {
      const nextIndex = tail + 1;
      advanceObservedStreamIndex(runtime, sessionId, nextIndex);
      return nextIndex;
    }
  } catch {}
  return undefined;
}

export function knownContinuationSession(
  runtime: Runtime,
  continuationToken: string,
): string | undefined {
  return cursorsByRuntime.get(runtime)?.byContinuation.get(continuationToken);
}

export function rememberContinuationSession(
  runtime: Runtime,
  continuationToken: string,
  sessionId: string,
): void {
  setBounded(cursorsOf(runtime).byContinuation, continuationToken, sessionId);
}

export function markReceiptOnly<T extends object>(options: T): T {
  receiptOnlyOptions.add(options);
  return options;
}

export function isReceiptOnly(options: object | undefined): boolean {
  return options !== undefined && receiptOnlyOptions.has(options);
}
