import type { SessionAuthContext } from "#shared/session-types.js";
import { type ContextContainer, contextStorage } from "#context/container.js";
import type { ContextReader } from "#context/key.js";
import { AuthKey, InitiatorAuthKey, SteeredByKey, TurnDeliveryIdsKey } from "#context/keys.js";

export interface TurnAuthority {
  readonly current: SessionAuthContext | null;
  readonly deliveryIds: readonly string[];
  readonly initiator: SessionAuthContext | null;
  readonly steeredBy: readonly SessionAuthContext[];
}

export interface SessionAuthSummary {
  readonly current: SessionAuthContext | null;
  readonly initiator: SessionAuthContext | null;
  readonly steeredBy?: readonly SessionAuthContext[];
}

export function readTurnAuthority(
  ctx: Pick<ContextReader, "get"> | undefined = contextStorage.getStore(),
): TurnAuthority {
  return {
    current: ctx?.get(AuthKey) ?? null,
    deliveryIds: ctx?.get(TurnDeliveryIdsKey) ?? [],
    initiator: ctx?.get(InitiatorAuthKey) ?? null,
    steeredBy: ctx?.get(SteeredByKey) ?? [],
  };
}

export function isTurnSteered(
  ctx: Pick<ContextReader, "get"> | undefined = contextStorage.getStore(),
): boolean {
  return (ctx?.get(SteeredByKey) ?? []).length > 0;
}

export function sessionAuthSummary(
  ctx: Pick<ContextReader, "get"> | undefined,
  options: { readonly fallbackInitiatorToCurrent?: boolean } = {},
): SessionAuthSummary {
  const authority = readTurnAuthority(ctx);
  const initiator =
    options.fallbackInitiatorToCurrent === true
      ? (authority.initiator ?? authority.current)
      : authority.initiator;
  return {
    current: authority.current,
    initiator,
    ...(authority.steeredBy.length > 0 && { steeredBy: authority.steeredBy }),
  };
}

export function clearTurnSteeredBy(ctx: Pick<ContextContainer, "delete">): void {
  ctx.delete(SteeredByKey);
}
