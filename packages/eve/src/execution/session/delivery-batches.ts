import type {
  ChannelDeliveryMetadataEntry,
  DeliverPayload,
  SessionAuthContext,
  TurnCaller,
} from "#channel/types.js";
import { continueTurnAuth, principalOf } from "#kernel/principal.js";
import type { UrlGrant } from "#shared/url-grant.js";

interface DeliverLike {
  readonly auth?: SessionAuthContext | null;
  readonly caller?: TurnCaller;
  readonly deliveryMetadata?: readonly ChannelDeliveryMetadataEntry[];
  readonly kind: "deliver";
  readonly payloads: readonly DeliverPayload[];
  readonly preserveAuthAttributes?: readonly string[];
  readonly steeredBy?: readonly SessionAuthContext[];
  readonly urlGrants?: readonly UrlGrant[];
}

export function coalesceDeliveries<T extends DeliverLike>(items: readonly T[]): T {
  const [first, ...rest] = items;

  if (first === undefined) {
    throw new Error("Cannot coalesce an empty delivery batch.");
  }

  let auth = first.auth;
  let caller = first.caller;
  let preserveAuthAttributes = first.preserveAuthAttributes;
  let steeredBy = first.steeredBy;
  const urlGrants: UrlGrant[] = [...(first.urlGrants ?? [])];
  const payloads = [...first.payloads];
  const deliveryMetadata = [...(first.deliveryMetadata ?? [])];

  for (const item of rest) {
    const payloadOffset = payloads.length;
    if (item.auth !== undefined) {
      const samePrincipal = auth !== undefined && principalOf(auth) === principalOf(item.auth);
      preserveAuthAttributes = samePrincipal
        ? intersectAttributeKeys(preserveAuthAttributes, item.preserveAuthAttributes)
        : item.preserveAuthAttributes;
      auth = samePrincipal
        ? continueTurnAuth(auth, item.auth, undefined, item.preserveAuthAttributes)
        : item.auth;
    }
    if (item.caller !== undefined) {
      if (caller !== undefined && caller.callId !== item.caller.callId) {
        throw new Error("Cannot coalesce deliveries from different turns.");
      }
      caller = item.caller;
    }
    steeredBy = item.steeredBy;
    if (item.urlGrants !== undefined) urlGrants.push(...item.urlGrants);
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
  if (preserveAuthAttributes === undefined) delete writable.preserveAuthAttributes;
  else writable.preserveAuthAttributes = preserveAuthAttributes;
  if (steeredBy === undefined) delete writable.steeredBy;
  else writable.steeredBy = steeredBy;
  if (urlGrants.length === 0) delete writable.urlGrants;
  else writable.urlGrants = urlGrants;
  return merged;
}

function intersectAttributeKeys(
  a: readonly string[] | undefined,
  b: readonly string[] | undefined,
): readonly string[] | undefined {
  if (!a?.length || !b?.length) return undefined;
  const keep = new Set(b);
  const common = a.filter((key) => keep.has(key));
  return common.length === 0 ? undefined : common;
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
