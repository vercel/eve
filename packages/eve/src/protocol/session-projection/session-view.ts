import type { SessionView as Tables, SessionPreviews } from "./tables.js";
import { emptyPreviews, SESSION_VIEW_TABLES } from "./fold.js";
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

const KEY = Symbol.for("eve.session-view-registry.v1");
type Shared = typeof globalThis & { [KEY]?: WeakMap<SessionView, Snapshot> };
const snapshots = ((globalThis as Shared)[KEY] ??= new WeakMap());
const immutableRows = new WeakMap<object, object>();

const EMPTY_TABLE: Readonly<Record<string, never>> = Object.freeze({});
const EMPTY_LIST: readonly never[] = Object.freeze([]);

function immutable<T>(value: T): T {
  if (value === null || typeof value !== "object") return value;
  const existing = immutableRows.get(value);
  if (existing !== undefined) return existing as T;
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

function table<TRow extends object>(
  rows: Readonly<Record<string, TRow>>,
): Readonly<Record<string, TRow>> {
  let out: Record<string, TRow> | undefined;
  for (const id in rows) {
    if (!Object.hasOwn(rows, id)) continue;
    (out ??= {})[id] = immutable(rows[id]!);
  }
  return out === undefined ? EMPTY_TABLE : Object.freeze(out);
}

export function snapshotOf(
  view: Tables,
  previews: SessionPreviews = emptyPreviews(),
  pending: readonly ReceivedEvent[] = EMPTY_LIST,
): SessionView {
  const snapshot = Object.freeze({}) as SessionView;
  const tables: Partial<{ -readonly [K in keyof Tables]: Tables[K] }> = {
    data: view.data?.length ? immutable(view.data) : EMPTY_LIST,
    position: view.position,
    selection: immutable(view.selection),
    session: immutable(view.session),
    usage: immutable(view.usage),
  };
  for (const name of SESSION_VIEW_TABLES)
    tables[name] = table(view[name] as Readonly<Record<string, object>>) as never;
  snapshots.set(snapshot, {
    tables: Object.freeze(tables as Tables),
    previews: Object.freeze({ calls: table(previews.calls), parts: table(previews.parts) }),
    pending: pending.length ? immutable(pending) : EMPTY_LIST,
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
