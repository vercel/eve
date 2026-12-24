import type { SessionAuthContext } from "#channel/types.js";
import { buildCallbackContext } from "#context/build-callback-context.js";
import { contextScopeValue, withContextScopeValue } from "#context/container.js";
import { createAuthorizationContext } from "#connections/authorization-context.js";
import type { ConnectionCallbackContext } from "#shared/connection-types.js";
import type { ApprovedCall } from "#tools/definition.js";

export function connectionRequestScope<T>(key = Symbol("connectionRequest")) {
  return {
    current: () => contextScopeValue<T>(key),
    run: <R>(value: T, fn: () => R) => withContextScopeValue(key, value, fn),
  };
}

const approvalScope = connectionRequestScope<ApprovedCall>(Symbol.for("eve.connectionApproval"));

export function withConnectionApproval<T>(
  connectionName: string,
  responder: SessionAuthContext | undefined,
  fn: () => T,
): T {
  if (responder === undefined) return fn();
  const auth = createAuthorizationContext({ scope: connectionName });
  const approval: ApprovedCall = {
    responder: {
      ...responder,
      getToken: (provider, options) => auth.getResponderToken(responder, provider, options),
    },
  };
  return approvalScope.run(approval, fn);
}

export function hasConnectionApproval(): boolean {
  return approvalScope.current() !== undefined;
}

export function buildConnectionCallbackContext(): ConnectionCallbackContext {
  const approval = approvalScope.current();
  return { ...buildCallbackContext(), ...(approval !== undefined && { approval }) };
}
