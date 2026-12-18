import type {
  ChannelDeliveryMetadataEntry,
  DeliverPayload,
  SessionAuthContext,
  TurnCaller,
} from "#channel/types.js";
import { continueTurnAuth, principalOf } from "#kernel/principal.js";

interface DeliverLike {
  readonly auth?: SessionAuthContext | null;
  readonly caller?: TurnCaller;
  readonly deliveryMetadata?: readonly ChannelDeliveryMetadataEntry[];
  readonly kind: "deliver";
  readonly payloads: readonly DeliverPayload[];
  readonly steeredBy?: readonly SessionAuthContext[];
}

export function coalesceDeliveries<T extends DeliverLike>(items: readonly T[]): T {
  const [first, ...rest] = items;

  if (first === undefined) {
    throw new Error("Cannot coalesce an empty delivery batch.");
  }

  let auth = first.auth;
  let caller = first.caller;
  let steeredBy = first.steeredBy;
  const payloads = [...first.payloads];
  const deliveryMetadata = [...(first.deliveryMetadata ?? [])];

  for (const item of rest) {
    const payloadOffset = payloads.length;
    if (item.auth !== undefined) {
      auth =
        auth != null && item.auth != null && principalOf(auth) === principalOf(item.auth)
          ? continueTurnAuth(auth, item.auth)
          : item.auth;
    }
    if (item.caller !== undefined) {
      if (caller !== undefined && caller.callId !== item.caller.callId) {
        throw new Error("Cannot coalesce deliveries from different turns.");
      }
      caller = item.caller;
    }
    steeredBy = item.steeredBy;
    payloads.push(...item.payloads);
    deliveryMetadata.push(
      ...(item.deliveryMetadata ?? []).map((entry) => ({
        ...entry,
        payloadIndex: entry.payloadIndex + payloadOffset,
      })),
    );
  }

  const merged: T = {
    ...first,
    auth,
    caller,
    deliveryMetadata: deliveryMetadata.length === 0 ? undefined : deliveryMetadata,
    payloads,
  };
  const writable = merged as { -readonly [K in keyof DeliverLike]: DeliverLike[K] };
  if (steeredBy === undefined) delete writable.steeredBy;
  else writable.steeredBy = steeredBy;
  return merged;
}

export function selectDeliveryPayloads<T extends DeliverLike>(
  delivery: T,
  selected: readonly { readonly index: number; readonly payload: DeliverPayload }[],
): T {
  const metadata = selected.flatMap(({ index }, payloadIndex) =>
    (delivery.deliveryMetadata ?? [])
      .filter((entry) => entry.payloadIndex === index)
      .map((entry) => ({ ...entry, payloadIndex })),
  );
  return {
    ...delivery,
    payloads: selected.map(({ payload }) => payload),
    deliveryMetadata: metadata.length === 0 ? undefined : metadata,
  };
}
