import { transition, type Transition } from "#harness/session-machine/commit.js";
import { type SessionEvent } from "#protocol/session-event.js";
import { type AuthorizationChallenge } from "#harness/authorization.js";
import { type StoppedCall } from "#harness/inline-tool-authorization.js";
import { failedCall } from "#harness/approval-outcome.js";
import { type HarnessStepInput } from "#harness/types.js";
import {
  interactionSettled,
  responseSettled,
  signInInteractionId,
  signInOpened,
} from "#harness/interaction-facts.js";
import { isWorkApproved } from "#kernel/work-phase.js";
import { type Batch, turnPosition, type SessionView } from "#harness/session-machine/view.js";
import { awaitSignIns, runnableCalls, settle } from "#harness/session-machine/transitions.js";
import { workSignIns } from "#harness/session-machine/suspended-steps.js";

import { isInteractionExpired } from "./deadlines.js";
import { withQueued } from "./input-queue.js";
import {
  signInAttemptKey,
  supersededChallenges,
  withSignIns,
  type SignInWaiter,
} from "./sign-ins.js";

export const SIGN_IN_EXPIRED_MESSAGE = "The sign-in request expired.";

export function withdrawSignIns(
  view: SessionView,
  reason: string,
  continuations?: readonly import("#harness/session-machine/transitions.js").ContinuationTransitionHooks[],
): Transition {
  const tables = view.projection.view;
  const waiting = view.turn.batches.flatMap((batch) => {
    const runnableIds = new Set(runnableCalls(view, batch).map((entry) => entry.call.callId));
    return Object.entries(batch.work).flatMap(([callId, work]) =>
      isWorkApproved(work) && !runnableIds.has(callId)
        ? [{ callId, signIns: workSignIns(work), toolName: work.call.toolName }]
        : [],
    );
  });
  const withdrawn = [...view.signIns, ...waiting.flatMap((call) => call.signIns)];
  const events = [
    ...new Map(withdrawn.map((challenge) => [signInAttemptKey(challenge), challenge])).values(),
  ].flatMap((challenge) => {
    const interactionId = signInInteractionId(challenge);
    return tables.interactions[interactionId]?.status === "open"
      ? [interactionSettled(interactionId, "withdrawn", { reason })]
      : [];
  });
  const settled = settle(
    view,
    {
      results: waiting.map(({ callId, toolName }) =>
        failedCall({ callId, message: reason, toolName }),
      ),
    },
    continuations,
  );
  return transition({ ...settled, events: [...events, ...settled.events], signIns: [] });
}

export function expireSignIns(
  view: SessionView,
  now: number,
  continuations?: readonly import("#harness/session-machine/transitions.js").ContinuationTransitionHooks[],
): Transition {
  const tables = view.projection.view;
  const expiredIds = new Set<string>();
  for (const challenge of view.signIns) {
    const interactionId = signInInteractionId(challenge);
    const row = tables.interactions[interactionId];
    if (row !== undefined && isInteractionExpired(row, now)) expiredIds.add(interactionId);
  }
  if (expiredIds.size === 0) return transition({ events: [], turn: view.turn });
  for (const challenge of view.signIns) {
    const interactionId = signInInteractionId(challenge);
    const waitsOn = tables.interactions[interactionId]?.request.signIn?.waitsOn;
    if (waitsOn !== undefined && expiredIds.has(waitsOn)) expiredIds.add(interactionId);
  }
  const expiredKeys = new Set(
    view.signIns
      .filter((challenge) => expiredIds.has(signInInteractionId(challenge)))
      .map(signInAttemptKey),
  );
  const events: SessionEvent[] = [];
  for (const interactionId of expiredIds) {
    const row = tables.interactions[interactionId];
    if (row?.status !== "open") continue;
    events.push(interactionSettled(interactionId, "expired", { reason: SIGN_IN_EXPIRED_MESSAGE }));
    if (
      "responseId" in row.subject &&
      tables.responses[row.subject.responseId]?.status === "submitted"
    ) {
      events.push(responseSettled(row.subject.responseId, "expired", SIGN_IN_EXPIRED_MESSAGE));
    }
  }
  const waiting = view.turn.batches.flatMap((batch) => {
    const runnableIds = new Set(runnableCalls(view, batch).map((entry) => entry.call.callId));
    return Object.entries(batch.work).flatMap(([callId, work]) => {
      if (!isWorkApproved(work) || runnableIds.has(callId)) return [];
      const blockedByExpired = workSignIns(work).some(
        (challenge) =>
          expiredKeys.has(signInAttemptKey(challenge)) ||
          expiredIds.has(signInInteractionId(challenge)),
      );
      return blockedByExpired ? [{ callId, toolName: work.call.toolName }] : [];
    });
  });
  const remainingSignIns = view.signIns.filter(
    (challenge) => !expiredIds.has(signInInteractionId(challenge)),
  );
  if (waiting.length === 0) {
    return transition({ events, signIns: remainingSignIns, turn: view.turn });
  }
  const settled = settle(
    view,
    {
      results: waiting.map(({ callId, toolName }) =>
        failedCall({ callId, message: SIGN_IN_EXPIRED_MESSAGE, toolName }),
      ),
    },
    continuations,
  );
  return transition({
    ...settled,
    events: [...events, ...settled.events],
    signIns: remainingSignIns,
  });
}

export function requireSignIn(
  view: SessionView,
  input: {
    readonly challenges: readonly AuthorizationChallenge[];
    readonly calls?: readonly StoppedCall[];
    readonly expiresAt?: (challenge: AuthorizationChallenge) => string | undefined;
    readonly waitOn?: SignInWaiter;
    readonly queued?: HarnessStepInput;
    readonly requester?: Batch["requester"];
  },
): Transition {
  const { turnId } = turnPosition(view.projection);
  const tables = view.projection.view;
  const opening = input.challenges.filter(
    (challenge) => tables.interactions[signInInteractionId(challenge)] === undefined,
  );
  const superseded = new Set(
    supersededChallenges(view.signIns, input.challenges)
      .map(signInInteractionId)
      .filter((interactionId) => tables.interactions[interactionId]?.status === "open"),
  );
  const events: SessionEvent[] = [
    ...[...superseded].map((interactionId) =>
      interactionSettled(interactionId, "abandoned", {
        reason: "Superseded by a newer authorization attempt.",
      }),
    ),
    ...opening.map((challenge) => {
      const opened = signInOpened(challenge, {
        expiresAt: input.expiresAt?.(challenge),
        subject:
          challenge.candidateId !== undefined &&
          tables.responses[challenge.candidateId] !== undefined
            ? { responseId: challenge.candidateId }
            : { turnId },
      });
      return { ...opened, data: input.waitOn?.(tables, opened.data, superseded) ?? opened.data };
    }),
  ];
  const turn = withQueued(view.turn, input.queued);
  const signIns = withSignIns(view.signIns, input.challenges);
  const { calls } = input;
  const batches =
    calls === undefined
      ? turn.batches
      : turn.batches.map((batch) =>
          awaitSignIns(batch, {
            challenges: input.challenges,
            requester: input.requester,
            stopped: calls,
          }),
        );
  return transition({ events, signIns, turn: { ...turn, batches } });
}
