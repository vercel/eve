import {
  callTurn,
  openInteractions,
  showsActivity,
} from "#protocol/session-projection/selectors.js";
import type { CallRow, SessionView as SessionTables } from "#protocol/session-projection/tables.js";
import { snapshotOf, type SessionView } from "#protocol/session-projection/session-view.js";
import { call, type CallObservation } from "#protocol/session-projection/public-view.js";
import type { ChannelAudience } from "#shared/channel-audience.js";

const MAX_CALLS_PER_CARD = 100;

/** One activity card of a turn. */
export interface TaskCard {
  readonly turnId: string;
  /** Stream position where the card begins (`0` for a turn's first card). */
  readonly since: number;
  /** Card state: `"blocked"`, `"working"`, or `"finished"`. */
  readonly state: "working" | "blocked" | "finished";
  /** The turn's calls shown on the card, in call order. */
  readonly calls: readonly CallObservation[];
  /** Immutable observation snapshot used to build the card. */
  readonly view: SessionView;
  /** Audience reading the card. */
  readonly audience: ChannelAudience;
}

export function taskCards(
  view: SessionTables,
  turnId: string,
  audience: ChannelAudience,
): readonly TaskCard[] {
  const calls = turnCalls(view, turnId);
  const starts = [0];
  let open: CallRow[] = [];
  for (const row of calls) {
    if (row.taskId === undefined) continue;
    if (
      open.length > 0 &&
      open.every((t) => t.closedAt !== undefined && t.closedAt < row.introducedAt)
    ) {
      starts.push(row.introducedAt);
      open = [];
    }
    open.push(row);
  }
  const cardOf = (row: CallRow) =>
    starts.findLastIndex(
      (s) => s <= (row.taskId !== undefined ? row.introducedAt : (row.closedAt ?? Infinity)),
    );
  const turnWorks = view.turns[turnId]?.status !== "settled";
  const snapshot = snapshotOf(view);
  return starts.map((since, index): TaskCard => {
    const matching = calls.filter((row) => cardOf(row) === index);
    let overflow = matching.length - MAX_CALLS_PER_CARD;
    const shown =
      overflow <= 0
        ? matching
        : matching.filter(
            (row) => !(overflow > 0 && row.status === "settled" && ((overflow -= 1), true)),
          );
    const tasks = shown.filter((row) => row.taskId !== undefined && row.status !== "settled");
    const state = tasks.some(
      (row) => openInteractions(view, { about: { callId: row.callId } }).length > 0,
    )
      ? "blocked"
      : tasks.length > 0 || (index === starts.length - 1 && turnWorks)
        ? "working"
        : "finished";
    return {
      audience,
      calls: shown.flatMap((row) => call(snapshot, row.callId) ?? []),
      since,
      state,
      turnId,
      view: snapshot,
    };
  });
}

export function workingTaskNames(view: SessionTables, turnId: string): readonly string[] {
  return turnCalls(view, turnId)
    .filter((row) => row.taskId !== undefined && row.status !== "settled")
    .map((row) => row.capability.name);
}

function turnCalls(view: SessionTables, turnId: string): readonly CallRow[] {
  return Object.values(view.calls)
    .filter(
      (row) =>
        showsActivity(row.capability) && !("callId" in row.owner) && callTurn(view, row) === turnId,
    )
    .sort((a, b) => a.introducedAt - b.introducedAt);
}
