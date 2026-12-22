import { continuationsOfKind } from "#execution/core/continuation-driver.js";
import type { SessionStore } from "#execution/core/step-session.js";
import {
  acceptAnswers,
  askInteractions,
  refuseAnswers,
  withdrawInteractions,
} from "#harness/session-machine/transitions.js";
import { earliestInteractionDeadline } from "#kernel/wait.js";
import type { ContinuationSummary } from "#kernel/continuation.js";
import type { InteractionOpenedData } from "#protocol/session-events/families/interaction.js";
import type { InteractionRow, ResponseRow } from "#protocol/session-projection/tables.js";

export type AskAnswer = {
  readonly expired?: true;
  readonly optionId?: string;
  readonly text?: string;
};

const tablesOf = (store: SessionStore) => store.view().projection.view;

export function standingAnswer(
  store: SessionStore,
  interactionId: string,
): ResponseRow | undefined {
  return Object.values(tablesOf(store).responses)
    .filter((row) => row.interactionId === interactionId && row.status === "admitted")
    .sort((a, b) => a.introducedAt - b.introducedAt)
    .at(-1);
}

export function answerOf(row: ResponseRow): AskAnswer {
  return {
    ...(row.value?.optionId !== undefined && { optionId: row.value.optionId }),
    ...(row.value?.text !== undefined && { text: row.value.text }),
  };
}

export function inspectHooked(store: SessionStore, kind: string): ContinuationSummary[] {
  const tables = tablesOf(store);
  return continuationsOfKind(store, kind).map((summary) => {
    const tokens = summary.waiting?.hookTokens;
    const ready = tokens?.some(
      (id) => tables.interactions[id]?.status !== "open" || standingAnswer(store, id) !== undefined,
    );
    if (ready === true) {
      const { waiting: _waiting, ...runnable } = summary;
      return runnable;
    }
    if (tokens === undefined || tokens.length === 0) return summary;
    const deadline = earliestInteractionDeadline(tables, new Set(tokens));
    if (deadline === undefined) return summary;
    const currentWake = summary.waiting?.wakeAt;
    const wakeAt = currentWake === undefined ? deadline : Math.min(currentWake, deadline);
    return { ...summary, waiting: { hookTokens: tokens, wakeAt } };
  });
}

export const openAsks = (store: SessionStore, asks: readonly InteractionOpenedData[]) =>
  store.apply(askInteractions(store.view(), asks));

export const settleAsks = (
  store: SessionStore,
  answers: readonly ResponseRow[],
  outcomeOf?: (answer: ResponseRow) => "accepted" | "declined",
) => store.apply(acceptAnswers(store.view(), answers, outcomeOf));

export const refuseAsks = (store: SessionStore, answers: readonly ResponseRow[], reason: string) =>
  store.apply(refuseAnswers(store.view(), answers, reason));

export function asksAbout(store: SessionStore, callId: string): InteractionRow[] {
  return Object.values(tablesOf(store).interactions).filter(
    (row) => row.status === "open" && "callId" in row.subject && row.subject.callId === callId,
  );
}

export const withdrawAsks = (
  store: SessionStore,
  rows: readonly InteractionRow[],
  reason: string,
) =>
  store.apply(
    withdrawInteractions(
      store.view(),
      rows.map((row) => row.interactionId),
      reason,
    ),
  );

export const expireAsks = (
  store: SessionStore,
  interactionIds: readonly string[],
  reason: string,
) => store.apply(withdrawInteractions(store.view(), interactionIds, reason, "expired"));
