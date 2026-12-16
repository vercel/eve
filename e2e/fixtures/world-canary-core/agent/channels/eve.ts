import type { AuthFn } from "eve/channels/auth";
import { eveChannel, type EveAuthFn } from "eve/channels/eve";

import { MEMORY_GATE_HEADER, ROUTER_AUTH_HEADER, USER_HEADER } from "../constants.js";

const authenticateRouter: AuthFn<Request> = (request) => {
  if (request.headers.get("authorization") !== ROUTER_AUTH_HEADER) return null;
  return {
    attributes: {},
    authenticator: "e2e-bearer",
    principalId: "canary-router",
    principalType: "service",
  };
};

const authenticateDefault: EveAuthFn = (request) => {
  const principalId = request.headers.get(USER_HEADER) ?? "e2e-canary-user";
  const canaryMemory = request.headers.get(MEMORY_GATE_HEADER) ?? "0";
  return {
    allowAgentInfo: true,
    attributes: { canaryMemory },
    authenticator: "e2e-fixture",
    issuer: "e2e",
    principalId,
    principalType: "user",
    subject: principalId,
  };
};

export default eveChannel({
  auth: [authenticateRouter, authenticateDefault],
  sessionAccess: (caller) => caller.authenticator === "e2e-fixture",
  trustedForwarders: (forwarder) => forwarder.principalId === "canary-router",
});
