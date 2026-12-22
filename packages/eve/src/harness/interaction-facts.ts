import type { AuthorizationChallenge } from "#harness/authorization.js";
import { defined, fact } from "#harness/facts.js";
import type { Cause } from "#protocol/session-events/envelope.js";
import type { FactOf } from "#protocol/session-events/facts.js";
import type {
  InteractionOpenedData,
  InteractionOutcome,
  InteractionRequest,
  InteractionSubject,
  SignInChallenge,
} from "#protocol/session-events/families/interaction.js";
import type {
  ResponseOutcome,
  ResponseSubmittedData,
  ResponseValue,
} from "#protocol/session-events/families/response.js";
import type { ApprovalAsk } from "#harness/session-machine/view.js";
import type { ConnectionPrincipal } from "#shared/connection-types.js";

export function interactionOpened(input: {
  readonly interactionId: string;
  readonly request: InteractionRequest;
  readonly subject: InteractionSubject;
  readonly origin?: InteractionOpenedData["origin"];
  readonly audience?: InteractionOpenedData["audience"];
}): FactOf<"interaction.opened"> {
  const { audience, interactionId, origin, request, subject } = input;
  return fact("interaction.opened", { audience, interactionId, origin, request, subject });
}

export function approvalOpened(ask: ApprovalAsk, expiresAt?: string): FactOf<"interaction.opened"> {
  return interactionOpened({
    interactionId: ask.interactionId,
    request: expiresAt === undefined ? ask.request : { ...ask.request, expiresAt },
    subject: { callId: ask.call.callId },
  });
}

export function signInInteractionId(
  challenge: Pick<AuthorizationChallenge, "attemptId" | "name">,
): string {
  return challenge.attemptId ?? challenge.name;
}

export function signInOpened(
  challenge: AuthorizationChallenge,
  input: {
    readonly subject: InteractionSubject;
    readonly origin?: InteractionOpenedData["origin"];
    readonly prompt?: string;
    readonly expiresAt?: string;
  },
): FactOf<"interaction.opened"> {
  return fact("interaction.opened", signInRequest(challenge, input));
}

export function signInRequest(
  challenge: AuthorizationChallenge,
  input: {
    readonly subject: InteractionSubject;
    readonly origin?: InteractionOpenedData["origin"];
    readonly prompt?: string;
    readonly expiresAt?: string;
  },
): InteractionOpenedData {
  const details = challenge.challenge;
  const signIn: SignInChallenge = defined({
    callbackUrl: challenge.hookUrl,
    displayName: details.displayName,
    expiresAt: details.expiresAt,
    grant: challenge.grant,
    instructions: details.instructions,
    name: challenge.name,
    principal: signInPrincipal(challenge.principal),
    url: details.url,
    userCode: details.userCode,
  });
  const request: InteractionRequest = defined({
    expiresAt: input.expiresAt,
    kind: "sign-in",
    link: details.url === undefined ? undefined : { url: details.url },
    prompt: input.prompt ?? details.instructions ?? `Authorization required for ${challenge.name}`,
    signIn,
  });
  return defined({
    audience:
      challenge.principalId === undefined ? undefined : { principalIds: [challenge.principalId] },
    interactionId: signInInteractionId(challenge),
    origin: input.origin,
    request,
    subject: input.subject,
  });
}

function signInPrincipal(principal: ConnectionPrincipal | undefined): SignInChallenge["principal"] {
  if (principal === undefined) return undefined;
  if (principal.type === "app") return { type: "app" };
  return principal.issuer === undefined
    ? { id: principal.id, type: "user" }
    : { id: principal.id, issuer: principal.issuer, type: "user" };
}

export function interactionSettled(
  interactionId: string,
  outcome: InteractionOutcome,
  input: {
    readonly reason?: string;
    readonly cause?: Cause;
    readonly response?: ResponseValue;
  } = {},
): FactOf<"interaction.settled"> {
  const response =
    input.response === undefined
      ? undefined
      : defined<{ optionId?: string; text?: string }>({
          optionId: input.response.optionId,
          text: input.response.text,
        });
  return fact("interaction.settled", {
    cause: input.cause,
    interactionId,
    outcome,
    reason: input.reason,
    response: response !== undefined && Object.keys(response).length > 0 ? response : undefined,
  });
}

export function responseSubmitted(binding: ResponseSubmittedData): FactOf<"response.submitted"> {
  const { deliveryId, interactionId, responseId, value } = binding;
  return fact("response.submitted", {
    deliveryId,
    interactionId,
    responseId,
    value: value !== undefined && Object.keys(value).length > 0 ? value : undefined,
  });
}

export function responseAdmitted(responseId: string): FactOf<"response.admitted"> {
  return { type: "response.admitted", data: { responseId } };
}

export function responseSettled(
  responseId: string,
  outcome: ResponseOutcome,
  reason?: string,
): FactOf<"response.settled"> {
  return fact("response.settled", { outcome, reason, responseId });
}
