import { eveChannel, type EveAuthFn } from "eve/channels/eve";

const EVAL_DRIVER = "workflow-e2e-user";

/** Fixture-only authentication; the eval driver reads agent info. */
const authenticate: EveAuthFn = (request) => {
  const forwarded = request.headers.get("x-eve-forwarded-principal-id");
  const principalId = forwarded ?? EVAL_DRIVER;
  return {
    allowAgentInfo: true,
    attributes: { fixture: "workflow-agent-probes" },
    authenticator: "e2e-fixture",
    issuer: "e2e",
    principalId,
    principalType: "user",
    subject: principalId,
  };
};

export default eveChannel({
  auth: authenticate,
  // The eval driver watches sessions that named users, other channels, and schedules start.
  sessionAccess: (caller) =>
    caller.authenticator === "e2e-fixture" && caller.principalId === EVAL_DRIVER,
});
