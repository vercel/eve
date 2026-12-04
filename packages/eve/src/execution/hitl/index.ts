import { requesterOnlyResponse } from "#approval/requester-only.js";
import { answerFromText } from "#channel/resolve-text.js";
import { buildCallbackContext } from "#context/build-callback-context.js";
import {
  callsBackForSession,
  notifyEndedSignInsForSession,
} from "#execution/hitl/sign-in-callbacks.js";
import {
  buildApprovalResponseAuth,
  handleApprovalResponsePolicyError,
} from "#execution/tool-auth.js";
import { isAuthorizationSignal } from "#harness/authorization.js";
import type { HitlPort, ResponderDecision, WeighResponderInput } from "#harness/ports.js";
import type { HarnessToolLookup } from "#harness/types.js";
import { isModelSignInName } from "#models/definition.js";
import { createLogger, logError } from "#internal/logging.js";
import { snapshotValue } from "#shared/value-delta.js";
import { isSteeredApprovalPolicy } from "#tools/approval/policies.js";

const TEMPORARILY_UNAVAILABLE_REASON =
  "Approval authorization is temporarily unavailable. Please try again.";
const FAILED_REASON = "We couldn’t verify your response. Please try again.";
const AUTHORIZER_TIMEOUT_MS = 10_000;

const log = createLogger("harness.hitl");

export function createExecutionHitlPort(): HitlPort {
  return {
    answerFromText,
    callsBackFor: callsBackForSession,
    isModelSignInName,
    notifyEndedSignIns: notifyEndedSignInsForSession,
    weighResponder,
  };
}

export async function weighResponder(input: WeighResponderInput): Promise<ResponderDecision> {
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
  try {
    const context = buildCallbackContext();
    const requestContext = {
      callId: input.request.call.callId,
      interactionId: input.request.interactionId,
      principal: input.step.requester ?? null,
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
    const outcome = await withTimeout(
      policy({
        auth: buildApprovalResponseAuth({
          responder: input.pending.responder,
          scope: input.responseId,
        }),
        request: requestContext,
        response: responseContext,
        session: {
          id: context.session.id,
          initiator: context.session.auth.initiator,
          parent: context.session.parent,
          turn: context.session.turn,
        },
      }),
    );
    if (outcome.status === "rejected") return { kind: "refused", reason: outcome.reason ?? "" };
    if (outcome.status !== "allowed") return { kind: "failed", reason: FAILED_REASON };
    return { kind: "allowed" };
  } catch (error) {
    const authorization = await handleApprovalResponsePolicyError(error).catch(() => undefined);
    if (isAuthorizationSignal(authorization))
      return { challenges: authorization.challenges, kind: "sign-in" };
    return { kind: "failed", reason: FAILED_REASON };
  }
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
