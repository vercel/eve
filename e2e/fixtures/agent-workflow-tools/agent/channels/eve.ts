import { eveChannel, type EveAuthFn } from "eve/channels/eve";

/**
 * Fixture-only authentication; the eval driver reads agent info. A read that names no principal
 * is the eval driver watching a session another channel or a schedule started, so it reads as the
 * deployment's own runtime principal, the way operator tooling does.
 */
const authenticate: EveAuthFn = (request) => {
  const forwarded = request.headers.get("x-eve-forwarded-principal-id");
  if (forwarded === null && request.method === "GET") {
    return {
      allowAgentInfo: true,
      attributes: { fixture: "workflow-agent-probes" },
      authenticator: "e2e-fixture",
      principalId: "workflow-e2e-driver",
      principalType: "runtime",
    };
  }
  const principalId = forwarded ?? "workflow-e2e-user";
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

export default eveChannel({ auth: authenticate });
