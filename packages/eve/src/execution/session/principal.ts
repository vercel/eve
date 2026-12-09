import type { SessionAuthContext } from "#channel/types.js";
import { AuthKey } from "#context/keys.js";
import type { TurnStepPayload } from "#execution/session/turn-step-types.js";
import {
  ANONYMOUS_PRINCIPAL,
  continueTurnAuth,
  principalOf,
  steeredByAfter,
} from "#kernel/principal.js";

export { ANONYMOUS_PRINCIPAL, continueTurnAuth, principalOf, steeredByAfter };

export function resolveTurnPrincipal(
  payload: TurnStepPayload | undefined,
  serializedContext: Record<string, unknown>,
): string {
  const auth = payload?.delivery?.auth;
  if (auth !== undefined) return principalOf(auth);
  return principalOf(serializedContext[AuthKey.name] as SessionAuthContext | null | undefined);
}
