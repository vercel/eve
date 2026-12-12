import type { ApprovalAsk } from "#harness/session-machine/state.js";
import type { SessionView } from "#harness/session-machine/view.js";
import { pendingApprovals } from "./approval-prompt.js";
import { standingAnswers } from "./interaction-ledger.js";

export function approvalExpiries(
  view: SessionView,
): readonly { readonly expiresAt: number; readonly request: ApprovalAsk }[] {
  const tables = view.projection.view;
  const standing = standingAnswers(tables);
  return view.turn.batches.flatMap((batch) =>
    pendingApprovals(view, batch).flatMap((request) => {
      const row = tables.interactions[request.interactionId];
      if (request.expiresAfterMs === undefined || row?.status !== "open") return [];
      if (standing.has(request.interactionId)) return [];
      return [{ expiresAt: Date.parse(row.startedAt) + request.expiresAfterMs, request }];
    }),
  );
}

export function approvalDeadline(view: SessionView): number | undefined {
  const deadlines = approvalExpiries(view).map(({ expiresAt }) => expiresAt);
  return deadlines.length === 0 ? undefined : Math.min(...deadlines);
}
