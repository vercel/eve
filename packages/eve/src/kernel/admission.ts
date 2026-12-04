import {
  ANONYMOUS_PRINCIPAL,
  principalOf,
  type PrincipalAuth,
  type TurnPrincipalPolicy,
} from "#kernel/principal.js";

const EVENT_CHANNEL_KINDS: ReadonlySet<string> = new Set(["channel-subscriptions", "mcp-events"]);

export interface SteeringTurn {
  readonly callerCallId: string | undefined;
  readonly principal: string;
}

export interface SteeringOptions {
  readonly heldSince?: number;
  readonly paused?: boolean;
}

export interface AdmissionDelivery {
  readonly auth?: PrincipalAuth | null;
  readonly caller?: { readonly callId: string };
  readonly deliveryMetadata?: readonly { readonly channelKind: string }[];
  readonly payloads: readonly { readonly answers?: unknown; readonly message?: unknown }[];
  readonly principalPolicy?: TurnPrincipalPolicy;
  readonly turnPolicy?: "steer" | "queue";
}

export function isEventChannelKind(channelKind: string): boolean {
  return EVENT_CHANNEL_KINDS.has(channelKind);
}

export function isSteeringDelivery(
  delivery: AdmissionDelivery,
  turn: SteeringTurn,
  options?: { readonly heldOnPerson?: boolean; readonly paused?: boolean },
): boolean {
  if (delivery.deliveryMetadata?.some(({ channelKind }) => isEventChannelKind(channelKind))) {
    return false;
  }
  const paused = options?.paused === true || options?.heldOnPerson === true;
  const joinsAnotherTurn =
    delivery.principalPolicy === "retain" &&
    delivery.auth != null &&
    principalOf(delivery.auth) !== ANONYMOUS_PRINCIPAL;
  return (
    (options?.heldOnPerson === true || (delivery.turnPolicy ?? "steer") === "steer") &&
    (delivery.caller === undefined || delivery.caller.callId === turn.callerCallId) &&
    (delivery.auth === undefined ||
      principalOf(delivery.auth) === turn.principal ||
      (!paused && joinsAnotherTurn))
  );
}

export function isSteeringMessage(
  delivery: AdmissionDelivery,
  turn: SteeringTurn,
  options?: { readonly paused?: boolean },
): boolean {
  return (
    isSteeringDelivery(delivery, turn, options) &&
    delivery.payloads.some(
      (payload) => payload.message !== undefined && payload.answers === undefined,
    )
  );
}

export function canCoalesceFollowup(
  firstPrincipal: string,
  activeCallId: string | undefined,
  next: Pick<AdmissionDelivery, "auth" | "caller">,
): boolean {
  if (firstPrincipal === ANONYMOUS_PRINCIPAL) return false;
  if (principalOf(next.auth) !== firstPrincipal) return false;
  return (
    activeCallId === undefined || next.caller === undefined || next.caller.callId === activeCallId
  );
}

export function cancelsRunningTurn(
  event: { readonly kind: string; readonly turnId?: string | null },
  state: { readonly control: boolean; readonly expectedTurnId: string },
): boolean {
  if (event.kind === "reset" || event.kind === "session-failure") return true;
  if (state.control) return false;
  if (event.kind === "clear") return true;
  if (event.kind !== "cancel") return false;
  return event.turnId === undefined || event.turnId === state.expectedTurnId;
}
