import { ContextContainer } from "#context/container.js";
import { AuthKey, SessionIdKey, SessionKey } from "#context/keys.js";

export {
  textStreamResult,
  toolCallsStreamResult,
  toolCallStreamResult,
  usage,
} from "#testing/scripted-model.js";

export function createApprovalContext(): ContextContainer {
  const responder = {
    attributes: {},
    authenticator: "test",
    issuer: "test",
    principalId: "user-1",
    principalType: "user" as const,
  };
  const ctx = new ContextContainer();
  ctx.set(AuthKey, responder);
  ctx.set(SessionIdKey, "generate-approval-resume-session");
  ctx.set(SessionKey, {
    auth: { current: responder, initiator: null },
    sessionId: "generate-approval-resume-session",
    turn: { id: "turn-1", sequence: 1 },
  });
  return ctx;
}
