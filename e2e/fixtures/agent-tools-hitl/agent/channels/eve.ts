import { eveChannel, type EveAuthFn } from "eve/channels/eve";

/**
 * Fixture-only authentication for interactive authorization evals; the eval driver reads agent info.
 * A read that names no fixture user is the eval driver watching a session someone else started,
 * so it reads as the deployment's own runtime principal, the way operator tooling does.
 */
const authenticate: EveAuthFn = (request) => {
  const named = request.headers.get("x-eve-fixture-user");
  if (named === null && request.method === "GET") {
    return {
      allowAgentInfo: true,
      attributes: { fixture: "authorized-response", flag: "none", model: "default" },
      authenticator: "e2e-fixture",
      principalId: "e2e-eval-driver",
      principalType: "runtime",
    };
  }
  const principalId = named ?? "e2e-approval-responder";
  return {
    allowAgentInfo: true,
    attributes: {
      fixture: "authorized-response",
      // Lets a hitl eval change what the current caller's policies and tools see.
      flag: request.headers.get("x-eve-fixture-flag") ?? "none",
      model: request.headers.get("x-eve-fixture-model") ?? "default",
    },
    authenticator: "e2e-fixture",
    issuer: "e2e",
    principalId,
    principalType: "user",
    subject: principalId,
  };
};

export default eveChannel({ auth: authenticate });
