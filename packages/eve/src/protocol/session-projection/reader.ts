import {
  answeredInteractionIds,
  openInteractions,
} from "#protocol/session-projection/selectors.js";
import type {
  AskedCall,
  InteractionRow,
  SessionView,
} from "#protocol/session-projection/tables.js";

export type { AskedCall };

export const SUPERSEDED_BY_MESSAGE = "superseded-by-message";

export function askedCall(view: SessionView, row: InteractionRow): AskedCall | undefined {
  if (row.origin !== undefined) return row.origin.call;
  if (!("callId" in row.subject)) return undefined;
  const call = view.calls[row.subject.callId];
  if (call === undefined) return undefined;
  return call.input === undefined
    ? { callId: call.callId, name: call.capability.name }
    : { callId: call.callId, input: call.input, name: call.capability.name };
}

export function openRequests(view: SessionView | undefined): readonly InteractionRow[] {
  if (view === undefined) return [];
  return openInteractions(view).filter((row) => row.request.kind !== "sign-in");
}

export function openSignIns(view: SessionView | undefined): readonly InteractionRow[] {
  return view === undefined ? [] : openInteractions(view, { kind: "sign-in" });
}

export function promptQueueHead(
  view: SessionView,
  answered: (interactionId: string) => boolean = () => false,
): InteractionRow | undefined {
  const admitted = answeredInteractionIds(view);
  const open = openRequests(view).filter(
    (row) => !answered(row.interactionId) && !admitted.has(row.interactionId),
  );
  return open.find((row) => row.request.kind === "budget") ?? open[0];
}
