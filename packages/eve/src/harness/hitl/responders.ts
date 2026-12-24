import {
  isUnauthenticatedQuestionResponder,
  REQUESTER_ONLY_FEEDBACK,
  requesterOnlyResponse,
  sameResponder,
  UNAUTHENTICATED_QUESTION_FEEDBACK,
} from "#approval/requester-only.js";
import { INTERACTION_EXPIRED_REASON, isInteractionExpired } from "./deadlines.js";
import { isSteeredApprovalPolicy, markSteeredResponseContext } from "#approval/steered-marker.js";
import { isTurnSteered } from "#context/turn-authority.js";
import { transition } from "#harness/session-machine/commit.js";
import type { SessionAuthContext } from "#shared/session-types.js";
import { buildCallbackContext } from "#context/build-callback-context.js";
import type { ContextReader } from "#context/key.js";
import { AuthKey, SessionKey } from "#context/keys.js";
import { hostOf } from "#context/core-host.js";
import type { ApprovalResponseAuth } from "#approval/definition.js";
import {
  getAuthorizationResult,
  isAuthorizationSignal,
  type AuthorizationChallenge,
} from "#harness/authorization.js";
import { responseAdmitted, responseSettled } from "#harness/interaction-facts.js";
import type { Transition } from "#harness/session-machine/commit.js";
import {
  batchForRequest,
  type ApprovalAsk,
  type Batch,
  type SessionView,
} from "#harness/session-machine/view.js";
import { workApprovalAsk } from "#harness/session-machine/suspended-steps.js";
import type { HarnessStepInput, HarnessToolLookup } from "#harness/types.js";
import { attachApprovalToolDirectory } from "#harness/tools.js";
import { createLogger, logError } from "#context/logging.js";
import type { SessionEvent } from "#protocol/session-event.js";
import type { HarnessInteractionRespondDecision } from "#shared/harness-definition.js";
import type { Answer } from "#shared/input.js";
import type { StepCatalog } from "#shared/step-catalog.js";
import { snapshotValue } from "#shared/value-delta.js";

const UNAUTHENTICATED_FEEDBACK = "Authentication is required to respond to this approval.";
const INVALID_FEEDBACK = "Respond to this approval with Approve or Cancel.";
const UNAVAILABLE_REASON =
  "The tool this approval was for is no longer available, so the call won't run.";
const TEMPORARILY_UNAVAILABLE_REASON =
  "Approval authorization is temporarily unavailable. Please try again.";
const FAILED_REASON = "We couldn’t verify your response. Please try again.";
const EXPIRED_REASON = "The approval response expired. Please submit a new response.";
const AUTHORIZER_TIMEOUT_MS = 10_000;
const RESPONSE_TTL_MS = 10 * 60_000;

const log = /*#__PURE__*/ createLogger("harness.hitl");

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
  ctx: ContextReader | undefined,
): ResponderCheck {
  const admit: string[] = [];
  const refused: { responseId?: string; reason: string }[] = [];
  const weigh: Record<string, PendingResponder> = {};
  const seen = new Set<string>();
  const refuse = (reason: string, responseId?: string) => {
    refused.push({ reason, responseId });
  };
  for (const response of delivery?.answers ?? []) {
    const { responder: auth, responseId } = response;
    if (seen.has(responseId)) continue;
    seen.add(responseId);
    if (view.projection.view.responses[responseId] !== undefined) continue;
    const targetInteraction = view.projection.view.interactions[response.interactionId];
    if (
      targetInteraction !== undefined &&
      (isInteractionExpired(targetInteraction, now) || targetInteraction.outcome === "expired")
    ) {
      refuse(INTERACTION_EXPIRED_REASON, responseId);
      continue;
    }
    const found = batchForRequest(view, response.interactionId);
    if (found?.work.phase.kind !== "awaiting_approval") {
      if (targetInteraction?.status === "open" && targetInteraction.request.kind === "question") {
        const current = currentResponder(ctx);
        const responder = auth !== undefined ? auth : current;
        if (isUnauthenticatedQuestionResponder(current, responder)) {
          refuse(UNAUTHENTICATED_QUESTION_FEEDBACK, responseId);
          continue;
        }
      }
      if (responseId !== undefined) admit.push(responseId);
      continue;
    }
    if (decisionOf(response) === undefined) {
      refuse(INVALID_FEEDBACK, responseId);
      continue;
    }
    if (found.work.phase.approval.responseAuth !== true) {
      const responder = auth !== undefined ? auth : currentResponder(ctx);
      const requester = found.batch.requester ?? null;
      if (requester !== null && responder === null) {
        refuse(UNAUTHENTICATED_FEEDBACK, responseId);
      } else if (requester !== null && responder !== null && !sameResponder(requester, responder)) {
        refuse(REQUESTER_ONLY_FEEDBACK, responseId);
      } else if (responseId !== undefined) {
        admit.push(responseId);
      }
      continue;
    }
    if (responseId === undefined) continue;
    const responder = auth !== undefined ? auth : buildCallbackContext(ctx).session.auth.current;
    if (responder === null) {
      refuse(UNAUTHENTICATED_FEEDBACK, responseId);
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
    readonly ctx: ContextReader | undefined;
    readonly evaluateRespond?: (input: {
      readonly answer: unknown;
      readonly batch: Batch;
      readonly coreDecision: HarnessInteractionRespondDecision;
      readonly interactionId: string;
      readonly request: ApprovalAsk;
      readonly responder: SessionAuthContext;
    }) => Promise<HarnessInteractionRespondDecision>;
    readonly now: number;
    readonly tools: () => Promise<HarnessToolLookup>;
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
    const interaction = tables.interactions[row.interactionId];
    if (
      interaction !== undefined &&
      (isInteractionExpired(interaction, input.now) || interaction.outcome === "expired")
    ) {
      events.push(responseSettled(responseId, "refused", INTERACTION_EXPIRED_REASON));
      continue;
    }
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
      !challengesResolved(input.ctx, pending.challenges!)
    )
      continue;
    const found = batchForRequest(view, row.interactionId);
    const request = found === undefined ? undefined : workApprovalAsk(found.callId, found.work);
    const decision = row.value?.optionId === "approve" ? "approve" : "deny";
    if (found === undefined || request === undefined) continue;
    const weighed = await weigh({
      batch: found.batch,
      ctx: input.ctx,
      decision,
      pending,
      request,
      responseId,
      tools: input.tools,
    });
    switch (weighed.kind) {
      case "allowed":
      case "refused": {
        const coreDecision: HarnessInteractionRespondDecision =
          weighed.kind === "refused"
            ? { reason: weighed.reason, status: "rejected" }
            : { status: "allowed" };
        const finalDecision =
          input.evaluateRespond === undefined
            ? coreDecision
            : await input.evaluateRespond({
                answer: row.value ?? {},
                batch: found.batch,
                coreDecision,
                interactionId: row.interactionId,
                request,
                responder: pending.responder,
              });
        if (weighed.kind === "allowed" && finalDecision.status === "allowed") {
          events.push(responseAdmitted(responseId));
          if (pending.contextId !== undefined && !(pending.contextId in clearedContext)) {
            const context = view.responderContext?.[pending.contextId];
            if (context !== undefined) {
              clearedContext[pending.contextId] = undefined;
              clientContext.push(...context);
            }
          }
        } else {
          const reason =
            finalDecision.status === "rejected"
              ? finalDecision.reason
              : coreDecision.status === "rejected"
                ? coreDecision.reason
                : FAILED_REASON;
          events.push(responseSettled(responseId, "refused", reason));
        }
        break;
      }
      case "failed":
        events.push(responseSettled(responseId, weighed.kind, weighed.reason));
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

type Weighed =
  | { readonly kind: "allowed" | "unavailable" }
  | { readonly kind: "refused" | "failed"; readonly reason: string }
  | { readonly kind: "sign-in"; readonly challenges: readonly AuthorizationChallenge[] };

async function weigh(input: {
  readonly batch: Batch;
  readonly ctx: ContextReader | undefined;
  readonly decision: "approve" | "deny";
  readonly pending: PendingResponder;
  readonly request: ApprovalAsk;
  readonly responseId: string;
  readonly tools: () => Promise<HarnessToolLookup>;
}): Promise<Weighed> {
  let tools: HarnessToolLookup;
  try {
    tools = await input.tools();
  } catch (error) {
    logError(log, "approval tools could not be restored", error, {
      interactionId: input.request.interactionId,
    });
    return { kind: "failed", reason: TEMPORARILY_UNAVAILABLE_REASON };
  }
  const definition = tools.get(input.request.call.toolName);
  if (definition === undefined) return { kind: "unavailable" };
  const { approval } = definition;
  const policy =
    approval !== undefined && typeof approval !== "function" ? approval.response : undefined;
  if (policy === undefined) return { kind: "failed", reason: TEMPORARILY_UNAVAILABLE_REASON };
  const authorization = hostOf(input.ctx).auth?.authorization;
  try {
    const context = buildCallbackContext(input.ctx);
    const requestContext = {
      callId: input.request.call.callId,
      interactionId: input.request.interactionId,
      principal: input.batch.requester ?? null,
      toolInput: snapshotValue(input.request.call.input),
      toolName: input.request.call.toolName,
    };
    const responseContext = { decision: input.decision, principal: input.pending.responder };
    if (
      input.request.callerOnly === true ||
      (approval !== undefined &&
        typeof approval !== "function" &&
        isSteeredApprovalPolicy(approval.request) &&
        (context.session.auth.steeredBy ?? []).length > 0)
    ) {
      const callerOnly = requesterOnlyResponse({
        request: requestContext,
        response: responseContext,
      });
      if (callerOnly.status === "rejected") {
        return { kind: "refused", reason: callerOnly.reason };
      }
    }
    const policyContext = {
      auth:
        authorization?.buildApprovalResponseAuth({
          responder: input.pending.responder,
          scope: input.responseId,
        }) ?? STANDALONE_RESPONSE_AUTH,
      request: requestContext,
      response: responseContext,
      session: {
        id: context.session.id,
        initiator: context.session.auth.initiator,
        parent: context.session.parent,
        turn: context.session.turn,
      },
    };
    if (input.ctx !== undefined && isTurnSteered(input.ctx)) {
      markSteeredResponseContext(policyContext);
    }
    const directory = "directory" in tools ? (tools as StepCatalog).directory : undefined;
    attachApprovalToolDirectory(policyContext, directory);
    const outcome = await withTimeout(policy(policyContext));
    if (outcome.status === "rejected") return { kind: "refused", reason: outcome.reason ?? "" };
    if (outcome.status !== "allowed") return { kind: "failed", reason: FAILED_REASON };
    return { kind: "allowed" };
  } catch (error) {
    const result =
      authorization === undefined
        ? error
        : await authorization.handleAuthorizationError(error).catch(() => undefined);
    if (isAuthorizationSignal(result)) return { challenges: result.challenges, kind: "sign-in" };
    return { kind: "failed", reason: FAILED_REASON };
  }
}

const STANDALONE_RESPONSE_AUTH_MESSAGE =
  "Responder OAuth tokens need the full eve host; this approval response policy can only read the responder's identity.";

const STANDALONE_RESPONSE_AUTH: ApprovalResponseAuth = {
  getToken: () => Promise.reject(new Error(STANDALONE_RESPONSE_AUTH_MESSAGE)),
  requireAuth: () => {
    throw new Error(STANDALONE_RESPONSE_AUTH_MESSAGE);
  },
};

function challengesResolved(
  ctx: ContextReader | undefined,
  challenges: readonly AuthorizationChallenge[],
): boolean {
  return (
    ctx !== undefined &&
    challenges.some((challenge) => getAuthorizationResult(ctx, challenge.name) !== undefined)
  );
}

function currentResponder(ctx: ContextReader | undefined): SessionAuthContext | null {
  return ctx?.get(AuthKey) ?? ctx?.get(SessionKey)?.auth.current ?? null;
}

function decisionOf(response: Answer): "approve" | "deny" | undefined {
  if (response.optionId === "approve") return "approve";
  if (response.optionId === "deny") return "deny";
  return undefined;
}

async function withTimeout<T>(promise: Promise<T> | T): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      Promise.resolve(promise),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(
          () => reject(new Error("Approval response authorizer timed out.")),
          AUTHORIZER_TIMEOUT_MS,
        );
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}
