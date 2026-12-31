import { buildCallbackContext } from "#context/build-callback-context.js";
import { contextScopeValue, withContextScopeValue } from "#context/container.js";
import type { SessionAuthContext } from "#context/keys.js";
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

export function createConnectionApproval(
  connectionName: string,
  responder: SessionAuthContext | undefined,
): ApprovedCall | undefined {
  if (responder === undefined) return undefined;
  const auth = createAuthorizationContext({ scope: connectionName });
  return {
    responder: {
      ...responder,
      getToken: (provider, options) => auth.getResponderToken(responder, provider, options),
    },
  };
}

export function withConnectionApprovalScope<T>(approval: ApprovedCall | undefined, fn: () => T): T {
  if (approval === undefined) return fn();
  return approvalScope.run(approval, fn);
}

export function withConnectionApproval<T>(
  connectionName: string,
  responder: SessionAuthContext | undefined,
  fn: () => T,
): T {
  return withConnectionApprovalScope(createConnectionApproval(connectionName, responder), fn);
}

export function currentConnectionApproval(): ApprovedCall | undefined {
  return approvalScope.current();
}

export function hasConnectionApproval(): boolean {
  return approvalScope.current() !== undefined;
}

export function buildConnectionCallbackContext(approval?: ApprovedCall): ConnectionCallbackContext {
  const effective = approval ?? currentConnectionApproval();
  return { ...buildCallbackContext(), ...(effective !== undefined && { approval: effective }) };
}
