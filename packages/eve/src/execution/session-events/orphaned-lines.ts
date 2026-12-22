import { readSessionStreamTailIndex, streamSessionLines } from "#execution/session-event-stream.js";
import {
  readDurableSession,
  replaceDurableSessionSnapshot,
  type DurableSessionState,
} from "#execution/durable-session-store.js";
import { advance } from "#harness/session-machine/current.js";
import { SESSION_PROJECTION_STATE_KEY, storedProjection } from "#harness/session-machine/view.js";
import { createLogger } from "#context/logging.js";
import { eventsOfLine } from "#protocol/session-lines.js";
import { type SessionEvent } from "#protocol/session-event.js";
import { type StoredLine } from "#protocol/session-events/envelope.js";
import { FACT_CATALOG, isFactType } from "#protocol/session-events/catalog.js";
import { initialSessionProjection, type SessionProjection } from "#protocol/session-projection.js";

const log = createLogger("execution.publish-session-events");

export interface OrphanedLine {
  readonly line: StoredLine;
  readonly position: number;
}

const interruptedAttempts = new WeakMap<WritableStream<Uint8Array>, readonly OrphanedLine[]>();

export async function readOrphanedLines(input: {
  readonly sessionId: string;
  readonly position: number;
  readonly sessionWritable: WritableStream<Uint8Array>;
  readonly rerun: boolean;
}): Promise<readonly OrphanedLine[]> {
  if (!input.rerun) return [];
  const { sessionId, sessionWritable, position: first } = input;
  let lines = interruptedAttempts.get(sessionWritable);
  if (lines === undefined) {
    lines = await readLinesFrom(sessionId, first);
    interruptedAttempts.set(sessionWritable, lines);
  }
  return lines.filter(({ position }) => position >= first);
}

export function followInterruptedAttempt(
  sessionWritable: WritableStream<Uint8Array>,
  state: DurableSessionState,
): DurableSessionState {
  const session = readDurableSession(state);
  const projection = storedProjection(session.state);
  const unwritten = (interruptedAttempts.get(sessionWritable) ?? []).filter(
    ({ position }) => position >= projection.view.position,
  );
  if (unwritten.length === 0) return state;
  log.error(
    "a retried step wrote less than its interrupted attempt; the session follows the stream",
    {
      lines: unwritten.length,
      sessionId: state.sessionId,
    },
  );
  return replaceDurableSessionSnapshot({
    session: {
      ...session,
      state: {
        ...session.state,
        [SESSION_PROJECTION_STATE_KEY]: foldOrphanedLines(projection, unwritten),
      },
    },
    state,
  });
}

export function isTrailingInformationalLine(line: StoredLine): boolean {
  if (!("facts" in line) || line.facts.length !== 1) return false;
  const type = (line.facts[0] as { readonly type?: unknown })?.type;
  return type === "data.emitted" || type === "sandbox.stopped";
}

function isOutOfBandLine(line: StoredLine | undefined): boolean {
  return line !== undefined && "facts" in line && line.outOfBand === true;
}

async function readLinesFrom(sessionId: string, first: number): Promise<OrphanedLine[]> {
  const tail = await readSessionStreamTailIndex(sessionId);
  if (tail + 1 < first) throw new Error("Session checkpoint is ahead of its stream.");
  const lines: OrphanedLine[] = [];
  if (tail < first) return lines;
  let physical = 0;
  let stepPosition = 0;
  for await (const record of streamSessionLines(sessionId, { follow: false, startIndex: 0 })) {
    if (record.position > tail) break;
    if (record.position !== physical) {
      throw new Error("Cannot reconcile an unreadable or missing session line.");
    }
    physical += 1;
    if (isOutOfBandLine(record.line)) continue;
    if (stepPosition >= first) {
      if (record.line === undefined) {
        throw new Error("Cannot reconcile an unreadable or missing session line.");
      }
      lines.push({ line: record.line, position: stepPosition });
    }
    stepPosition += 1;
  }
  if (physical !== tail + 1) throw new Error("Session stream ended before its reported tail.");
  if (stepPosition < first) throw new Error("Session checkpoint is ahead of its stream.");
  return lines;
}

export function foldOrphanedLines(
  projection: SessionProjection,
  lines: readonly OrphanedLine[],
): SessionProjection {
  let next = projection;
  for (const { line, position } of lines) {
    const events = "facts" in line ? eventsOfLine(line, position, line.at) : [];
    next = advance(next, line, position, events);
  }
  return next;
}

export async function reconcilePublishedSessionLines(
  checkpoint: SessionProjection | undefined,
  sessionId: string,
): Promise<SessionProjection> {
  const projection = checkpoint ?? initialSessionProjection();
  return foldOrphanedLines(projection, await readLinesFrom(sessionId, projection.view.position));
}

export function sameLine(
  orphaned: StoredLine,
  line: StoredLine<SessionEvent, SessionEvent>,
): boolean {
  if ("progress" in line || "progress" in orphaned) {
    return (
      "progress" in line &&
      "progress" in orphaned &&
      JSON.stringify(orphaned.progress) === JSON.stringify(line.progress)
    );
  }
  const identity = (fact: unknown) => {
    const { data, type } = fact as SessionEvent;
    if (!isFactType(type)) return String(type);
    const id = (data as Readonly<Record<string, unknown>>)[FACT_CATALOG[type].idField];
    return `${type}:${String(id)}`;
  };
  return (
    orphaned.facts.length === line.facts.length &&
    orphaned.facts.every((fact, index) => identity(fact) === identity(line.facts[index]))
  );
}
