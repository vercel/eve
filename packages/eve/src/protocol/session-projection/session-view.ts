import type { SessionView as Tables, SessionPreviews } from "./tables.js";
import { emptyPreviews } from "./fold.js";
import type { ReceivedEvent } from "./fold.js";

declare const sessionViewBrand: unique symbol;

/** An immutable observation snapshot. Persist events and cursors, not its backing representation. */
export interface SessionView {
  readonly [sessionViewBrand]: true;
}

interface Snapshot {
  readonly tables: Tables;
  readonly previews: SessionPreviews;
  readonly pending: readonly ReceivedEvent[];
}

const EVE_GLOBALS_KEY = "__eve_globals__" as const;
type EveGlobalHost = typeof globalThis & { [EVE_GLOBALS_KEY]?: Map<string, unknown> };
const globals = ((globalThis as EveGlobalHost)[EVE_GLOBALS_KEY] ??= new Map());
const SESSION_VIEW_KEY = "eve.session-view-registry.v1";
const snapshots =
  (globals.get(SESSION_VIEW_KEY) as WeakMap<SessionView, Snapshot> | undefined) ??
  (() => {
    const next = new WeakMap<SessionView, Snapshot>();
    globals.set(SESSION_VIEW_KEY, next);
    return next;
  })();
const immutableRows = new WeakMap<object, object>();

const EMPTY_TABLE: Readonly<Record<string, never>> = Object.freeze({});
const EMPTY_LIST: readonly never[] = Object.freeze([]);

function immutable(value: unknown): unknown {
  if (value === null || typeof value !== "object") return value;
  const existing = immutableRows.get(value);
  if (existing !== undefined) return existing;
  const copy = structuredClone(value);
  const pending: object[] = [copy];
  const seen = new Set<object>();
  while (pending.length > 0) {
    const next = pending.pop()!;
    if (seen.has(next)) continue;
    seen.add(next);
    for (const child of Object.values(next)) {
      if (child !== null && typeof child === "object") pending.push(child);
    }
    Object.freeze(next);
  }
  immutableRows.set(value, copy);
  immutableRows.set(copy, copy);
  return copy;
}

function table(rows: Readonly<Record<string, unknown>>): Readonly<Record<string, unknown>> {
  let out: Record<string, unknown> | undefined;
  for (const id in rows) {
    if (!Object.hasOwn(rows, id)) continue;
    const row = immutable(rows[id]);
    out ??= {};
    if (id === "__proto__") {
      Object.defineProperty(out, id, {
        configurable: true,
        enumerable: true,
        value: row,
        writable: true,
      });
    } else {
      out[id] = row;
    }
  }
  return out === undefined ? EMPTY_TABLE : Object.freeze(out);
}

export function snapshotOf(
  view: Tables,
  previews: SessionPreviews = emptyPreviews(),
  pending: readonly ReceivedEvent[] = EMPTY_LIST,
): SessionView {
  const snapshot = Object.freeze({}) as SessionView;
  snapshots.set(snapshot, {
    tables: Object.freeze({
      position: view.position,
      session: immutable(view.session),
      calls: table(view.calls),
      changes: table(view.changes),
      children: table(view.children),
      data: view.data?.length ? immutable(view.data) : EMPTY_LIST,
      deliveries: table(view.deliveries),
      interactions: table(view.interactions),
      parts: table(view.parts),
      responses: table(view.responses),
      runs: table(view.runs),
      tasks: table(view.tasks),
      turns: table(view.turns),
      usage: immutable(view.usage),
      selection: immutable(view.selection),
    } satisfies Record<keyof Tables, unknown>) as Tables,
    previews: Object.freeze({
      calls: table(previews.calls),
      parts: table(previews.parts),
    } satisfies Record<keyof SessionPreviews, unknown>) as SessionPreviews,
    pending: (pending.length ? immutable(pending) : EMPTY_LIST) as readonly ReceivedEvent[],
  });
  return snapshot;
}

export function snapshotState(view: SessionView): Snapshot {
  const state = snapshots.get(view);
  if (state === undefined)
    throw new TypeError(
      "Invalid SessionView. Use emptySessionView() or a snapshot supplied by eve.",
    );
  return state;
}

export function sessionTables(view: SessionView): Tables {
  return snapshotState(view).tables;
}
