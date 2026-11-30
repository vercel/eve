import {
  decodeDeliveryAddress,
  hookAddress,
  type DeliveryAddress,
  type InboxItem,
} from "#execution/durable.js";
import { createHookConflictError } from "#execution/hook-ownership.js";
import {
  logicalSessionInboxToken,
  logicalSessionToken,
  sessionCommandHookToken,
} from "#execution/session-inbox/address.js";
import type {
  InboxHook,
  SessionInboxPayload,
  SessionInboxTransport,
} from "#execution/session-inbox/inbox.js";

export type ClaimResult =
  | { readonly claimed: true }
  | { readonly claimed: false; readonly heldBy: string };

export interface SessionInboxSource {
  itemsAfter(seq: number, limit: number): Promise<readonly InboxItem[]>;
  arrival(): Promise<void>;
  claim(address: DeliveryAddress): Promise<ClaimResult>;
}

export interface SessionInbox extends SessionInboxTransport<InboxHook & { stop(): void }> {
  yielded(): number;
}

const ITEMS_PAGE = 100;

export function sessionInbox(
  sessionId: string,
  source: SessionInboxSource,
  options: { readonly throughSeq: number },
): SessionInbox {
  const command = sessionCommandHookToken(sessionId);
  const seqs = new WeakMap<object, number>();
  let next = options.throughSeq;
  return {
    yielded: () => next,
    open(token) {
      let stopped = false;
      let wakeHook: (() => void) | undefined;
      return {
        token,
        stop() {
          stopped = true;
          wakeHook?.();
        },
        async *[Symbol.asyncIterator](): AsyncGenerator<SessionInboxPayload> {
          while (!stopped) {
            const items = token === command ? await source.itemsAfter(next, ITEMS_PAGE) : [];
            for (const item of items) {
              if (stopped) return;
              next = item.seq;
              const payload = structuredClone(inboxPayloadOf(item));
              seqs.set(payload, item.seq);
              for (const message of (payload as { messages?: object[] }).messages ?? [])
                seqs.set(message, item.seq);
              yield payload;
            }
            if (items.length > 0) continue;
            await new Promise<void>((resolve) => {
              wakeHook = resolve;
              void source.arrival().then(resolve);
            });
          }
        },
      };
    },
    async confirm(hook) {
      const claimed = await source.claim(canonicalAddress(hookAddress(hook.token)));
      if (!claimed.claimed) throw createHookConflictError(hook.token, claimed.heldBy);
    },
    async dispose(hook) {
      hook.stop();
    },
    consumedThrough: options.throughSeq,
    isTakenOver: () => false,
    ownerRunId: () => sessionId,
    now: () => Date.now(),
    seqOf: (payload) => seqs.get(payload),
  };
}

export function inboxPayloadOf(item: InboxItem): SessionInboxPayload {
  return item.body.kind === "deliver"
    ? (item.body.payload as SessionInboxPayload)
    : ({ kind: "cancel", deliveryId: item.id } as SessionInboxPayload);
}

export function canonicalAddress(to: DeliveryAddress): DeliveryAddress {
  const address = decodeDeliveryAddress(to);
  if (address.kind === "session") return hookAddress(logicalSessionToken(address.address));
  return hookAddress(logicalSessionInboxToken(address.token) ?? address.token);
}
