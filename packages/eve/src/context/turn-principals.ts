import type { SessionAuthContext } from "#shared/session-types.js";
import { contextStorage, type AlsContext } from "#context/container.js";
import {
  AuthKey,
  InitiatorAuthKey,
  SessionIdKey,
  SessionKey,
  type SessionAuth,
} from "#context/keys.js";
import { sessionAuthSummary } from "#context/turn-authority.js";

function activeContext(): AlsContext | undefined {
  return contextStorage.getStore();
}

export function readActiveSession():
  | { readonly auth: SessionAuth; readonly id: string }
  | undefined {
  const context = activeContext();
  if (context === undefined) return undefined;
  const session = context.get(SessionKey);
  const id = context.get(SessionIdKey) ?? session?.sessionId;
  if (id === undefined) return undefined;
  return {
    auth: session?.auth ?? sessionAuthSummary(context, { fallbackInitiatorToCurrent: true }),
    id,
  };
}

export function readTurnPrincipals():
  | { readonly current: SessionAuthContext; readonly initiator?: SessionAuthContext }
  | undefined {
  const context = activeContext();
  const session = context?.get(SessionKey)?.auth;
  const current = identified(context?.get(AuthKey) ?? session?.current);
  if (current === undefined) return undefined;
  const initiator = identified(context?.get(InitiatorAuthKey) ?? session?.initiator);
  return initiator === undefined || initiator === current ? { current } : { current, initiator };
}

function identified(auth: SessionAuthContext | null | undefined): SessionAuthContext | undefined {
  return auth === null || auth === undefined || auth.principalType === "anonymous"
    ? undefined
    : auth;
}
