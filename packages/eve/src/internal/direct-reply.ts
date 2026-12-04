const directReplyKey = "__eveDirectReply";

type DirectReplyCarrier = {
  [directReplyKey]?: true;
};

export function attachDirectReply<T extends object>(target: T): T {
  (target as T & DirectReplyCarrier)[directReplyKey] = true;
  return target;
}

export function isDirectReply(target: object | undefined): boolean {
  return (target as DirectReplyCarrier | undefined)?.[directReplyKey] === true;
}

export function isDirectReplyDelivery(delivery: { readonly payloads: readonly object[] }): boolean {
  return delivery.payloads.some(isDirectReply);
}
