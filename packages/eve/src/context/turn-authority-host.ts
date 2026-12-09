import type { SessionAuthContext } from "#channel/types.js";
import type { ContextContainer } from "#context/container.js";
import { AuthKey, InitiatorAuthKey, SteeredByKey, TurnDeliveryIdsKey } from "#context/keys.js";
import { principalOf, steeredByAfter } from "#kernel/principal.js";

export function setTurnSteeredBy(
  ctx: Pick<ContextContainer, "delete" | "set">,
  steeredBy: readonly SessionAuthContext[] | undefined,
): void {
  if (steeredBy === undefined || steeredBy.length === 0) {
    ctx.delete(SteeredByKey);
  } else {
    ctx.set(SteeredByKey, steeredBy);
  }
}

export function setTurnInitiatorIfUnset(
  ctx: Pick<ContextContainer, "has" | "set">,
  initiator: SessionAuthContext | null,
): void {
  if (!ctx.has(InitiatorAuthKey)) {
    ctx.set(InitiatorAuthKey, initiator);
  }
}

export function appendTurnDeliveryIds(
  ctx: Pick<ContextContainer, "get" | "set">,
  deliveryIds: readonly string[],
): void {
  const existing = ctx.get(TurnDeliveryIdsKey);
  ctx.set(
    TurnDeliveryIdsKey,
    existing === undefined ? [...deliveryIds] : [...new Set([...existing, ...deliveryIds])],
  );
}

export function replaceTurnDeliveryIds(
  ctx: Pick<ContextContainer, "set">,
  deliveryIds: readonly string[],
): void {
  ctx.set(TurnDeliveryIdsKey, [...deliveryIds]);
}

export function copySerializedTurnAuthority(
  target: Record<string, unknown>,
  source: Record<string, unknown>,
): Record<string, unknown> {
  const next: Record<string, unknown> = {
    ...target,
    [AuthKey.name]: source[AuthKey.name],
    [TurnDeliveryIdsKey.name]: source[TurnDeliveryIdsKey.name],
  };
  if (SteeredByKey.name in source) {
    next[SteeredByKey.name] = source[SteeredByKey.name];
  } else {
    delete next[SteeredByKey.name];
  }
  return next;
}

export function appendSerializedTurnDeliveryIds(
  serialized: Record<string, unknown>,
  deliveryIds: readonly string[],
): void {
  const current = (serialized[TurnDeliveryIdsKey.name] as readonly string[] | undefined) ?? [];
  serialized[TurnDeliveryIdsKey.name] = [...new Set([...current, ...deliveryIds])];
}

export function steerSerializedTurnByAnswer(
  serialized: Record<string, unknown>,
  responder: SessionAuthContext | null | undefined,
): void {
  const caller = serialized[AuthKey.name] as SessionAuthContext | null | undefined;
  if (principalOf(responder) === principalOf(caller)) return;
  const steeredBy = steeredByAfter(
    (serialized[SteeredByKey.name] as readonly SessionAuthContext[] | undefined) ?? [],
    caller,
    responder,
  );
  if (steeredBy.length > 0) serialized[SteeredByKey.name] = steeredBy;
}
