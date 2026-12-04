import { REQUESTER_ONLY_FEEDBACK, sameResponder } from "#approval/requester-only.js";
import { transition } from "#harness/session-machine/commit.js";
import type { SessionAuthContext } from "#channel/types.js";
import { contextStorage } from "#context/container.js";
import { AuthKey, SessionKey } from "#context/keys.js";
import { getAuthorizationResult, type AuthorizationChallenge } from "#harness/authorization.js";
import { responseAdmitted, responseSettled } from "#harness/interaction-facts.js";
import type { HitlPort } from "#harness/ports.js";
import type { Transition } from "#harness/session-machine/commit.js";
import { stepForRequest, type SessionView } from "#harness/session-machine/view.js";
import type { HarnessStepInput, HarnessToolLookup } from "#harness/types.js";
import type { SessionEvent } from "#protocol/session-event.js";
import type { Answer } from "#shared/input.js";

const UNAUTHENTICATED_FEEDBACK = "Authentication is required to respond to this approval.";
const INVALID_FEEDBACK = "Respond to this approval with Approve or Cancel.";
const UNAVAILABLE_REASON =
  "The tool this approval was for is no longer available, so the call won't run.";
const EXPIRED_REASON = "The approval response expired. Please submit a new response.";
const RESPONSE_TTL_MS = 10 * 60_000;

export interface PendingResponder {
  readonly responder: SessionAuthContext;
  readonly expiresAt: number;
  readonly challenges?: readonly AuthorizationChallenge[];
  readonly contextId?: string;
}

export interface ResponderCheck {
  readonly admit: readonly string[];
  readonly refused: readonly { readonly responseId?: string; readonly reason: string }[];
  readonly weigh: Readonly<Record<string, PendingResponder>>;
}

export function checkResponders(
  view: SessionView,
  delivery: HarnessStepInput | undefined,
  now: number,
): ResponderCheck {
  const admit: string[] = [];
  const refused: { responseId?: string; reason: string }[] = [];
  const weigh: Record<string, PendingResponder> = {};
  const seen = new Set<string>();
  for (const response of delivery?.answers ?? []) {
    const { responder: auth, responseId } = response;
    if (seen.has(responseId)) continue;
    seen.add(responseId);
    if (view.projection.view.responses[responseId] !== undefined) continue;
    const step = stepForRequest(view, response.interactionId);
    const request = step?.requests.find((asked) => asked.interactionId === response.interactionId);
    if (step === undefined || request === undefined) {
      if (responseId !== undefined) admit.push(responseId);
      continue;
    }
    const decision = decisionOf(response);
    if (decision === undefined) {
      refused.push({ reason: INVALID_FEEDBACK, responseId });
      continue;
    }
    const gated = step.responseAuthRequiredRequestIds?.includes(request.interactionId) === true;
    if (!gated) {
      const responder = auth !== undefined ? auth : currentResponder();
      const requester = step.requester ?? null;
      if (requester !== null && responder === null) {
        refused.push({ reason: UNAUTHENTICATED_FEEDBACK, responseId });
        continue;
      }
      if (requester !== null && responder !== null && !sameResponder(requester, responder)) {
        refused.push({ reason: REQUESTER_ONLY_FEEDBACK, responseId });
        continue;
      }
      if (responseId !== undefined) admit.push(responseId);
      continue;
    }
    if (responseId === undefined) continue;
    const responder = auth !== undefined ? auth : currentResponder();
    if (responder === null) {
      refused.push({ reason: UNAUTHENTICATED_FEEDBACK, responseId });
      continue;
    }
    weigh[responseId] = { expiresAt: now + RESPONSE_TTL_MS, responder };
  }
  return { admit, refused, weigh };
}

export interface WeighedResponders extends Transition {
  readonly challenges: readonly AuthorizationChallenge[];
  readonly clientContext?: readonly string[];
  readonly unavailable: readonly string[];
}

export async function weighResponders(
  view: SessionView,
  input: {
    readonly now: number;
    readonly tools: () => Promise<HarnessToolLookup>;
    readonly weighResponder: HitlPort["weighResponder"];
  },
): Promise<WeighedResponders> {
  const tables = view.projection.view;
  const recorded = view.responders;
  const events: SessionEvent[] = [];
  const challenges: AuthorizationChallenge[] = [];
  const clientContext: string[] = [];
  const clearedContext: Record<string, undefined> = {};
  const unavailable: string[] = [];
  const upsert: Record<string, PendingResponder> = {};
  const revised = revisedAnswers(view, input.now);
  for (const [responseId, pending] of Object.entries(recorded)) {
    const row = tables.responses[responseId];
    if (row?.status !== "submitted") continue;
    if (pending.expiresAt <= input.now) {
      events.push(responseSettled(responseId, "expired", EXPIRED_REASON));
      continue;
    }
    if (revised.has(responseId)) {
      events.push(responseSettled(responseId, "withdrawn", "revised"));
      continue;
    }
    if (
      (pending.challenges?.length ?? 0) > 0 &&
      !pending.challenges!.some((challenge) => getAuthorizationResult(challenge.name) !== undefined)
    )
      continue;
    const step = stepForRequest(view, row.interactionId);
    const request = step?.requests.find((asked) => asked.interactionId === row.interactionId);
    const decision = row.value?.optionId === "approve" ? "approve" : "deny";
    if (step === undefined || request === undefined) continue;
    const weighed = await input.weighResponder({
      decision,
      pending,
      request,
      responseId,
      step,
      tools: input.tools,
    });
    switch (weighed.kind) {
      case "allowed":
        events.push(responseAdmitted(responseId));
        if (pending.contextId !== undefined && !(pending.contextId in clearedContext)) {
          const context = view.responderContext?.[pending.contextId];
          if (context !== undefined) {
            clearedContext[pending.contextId] = undefined;
            clientContext.push(...context);
          }
        }
        break;
      case "refused":
        events.push(responseSettled(responseId, "refused", weighed.reason));
        break;
      case "failed":
        events.push(responseSettled(responseId, "failed", weighed.reason));
        break;
      case "unavailable":
        events.push(responseSettled(responseId, "failed", UNAVAILABLE_REASON));
        unavailable.push(request.interactionId);
        break;
      case "sign-in": {
        const asked = weighed.challenges.map((challenge) => ({
          ...challenge,
          candidateId: responseId,
        }));
        challenges.push(...asked);
        const expiresAt = Math.min(
          pending.expiresAt,
          ...asked
            .map((challenge) => Date.parse(challenge.challenge.expiresAt ?? ""))
            .filter(Number.isFinite),
        );
        upsert[responseId] = { ...pending, challenges: asked, expiresAt };
        break;
      }
    }
  }
  return transition({
    challenges,
    ...(clientContext.length > 0 && { clientContext, responderContext: clearedContext }),
    events,
    responders: upsert,
    turn: view.turn,
    unavailable,
  });
}

function revisedAnswers(view: SessionView, now: number): ReadonlySet<string> {
  const tables = view.projection.view;
  const latest = new Map<string, { readonly introducedAt: number; readonly responseId: string }>();
  const revised = new Set<string>();
  for (const [responseId, pending] of Object.entries(view.responders)) {
    const row = tables.responses[responseId];
    if (row?.status !== "submitted" || pending.expiresAt <= now) continue;
    if ((pending.challenges?.length ?? 0) > 0) continue;
    const { authenticator, issuer, principalId, principalType } = pending.responder;
    const key = JSON.stringify([
      row.interactionId,
      authenticator,
      issuer ?? "",
      principalType,
      principalId,
    ]);
    const prior = latest.get(key);
    if (prior !== undefined && prior.introducedAt > row.introducedAt) {
      revised.add(responseId);
      continue;
    }
    if (prior !== undefined) revised.add(prior.responseId);
    latest.set(key, { introducedAt: row.introducedAt, responseId });
  }
  return revised;
}

function currentResponder(): SessionAuthContext | null {
  const context = contextStorage.getStore();
  return context?.get(AuthKey) ?? context?.get(SessionKey)?.auth.current ?? null;
}

function decisionOf(response: Answer): "approve" | "deny" | undefined {
  if (response.optionId === "approve") return "approve";
  if (response.optionId === "deny") return "deny";
  return undefined;
}
