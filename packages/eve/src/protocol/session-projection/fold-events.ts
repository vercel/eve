import { isProgressType } from "#protocol/session-events/catalog.js";
import type { StoredLine } from "#protocol/session-events/envelope.js";
import {
  emptyPreviews,
  emptySessionView,
  foldLine,
  type FoldOptions,
  type ReceivedEvent,
} from "./fold.js";
import type { SessionPreviews, SessionView } from "./tables.js";

export function foldEvents<TEvent extends ReceivedEvent>(
  view: SessionView,
  events: readonly TEvent[],
  options: FoldOptions & { readonly previews?: SessionPreviews } = {},
): readonly TEvent[] {
  let start = 0;
  while (start < events.length) {
    const line = events[start]!.meta.position.line;
    let end = start + 1;
    while (end < events.length && events[end]!.meta.position.line === line) end += 1;
    const group = events.slice(start, end);
    const last = group.at(-1)!;
    if (last.meta.endOfLine === false) return events.slice(start);
    const first = group[0]!;
    const stored: StoredLine =
      group.length === 1 && isProgressType(first.type)
        ? { progress: first }
        : { at: first.meta.at, facts: group };
    foldLine(view, stored, line, options);
    start = end;
  }
  return [];
}

export function viewOfEvents(events: readonly ReceivedEvent[]): {
  readonly view: SessionView;
  readonly previews: SessionPreviews;
} {
  const view = emptySessionView();
  const previews = emptyPreviews();
  foldEvents(view, events, { previews });
  return { previews, view };
}
