import { randomUUID } from "node:crypto";

import { loadDemoStore, updateDemoStore } from "./demo-store.js";
import { findCustomerById, normalizeOrderId, orderExists } from "./orders.js";

export interface TicketReply {
  id: string;
  author: string;
  message: string;
  sentAt: string;
}

export interface TicketCaller {
  email?: string;
  phone?: string;
  principalId?: string;
  issuer?: string;
}

export interface EscalationTicket {
  ticketId: string;
  orderId: string | null;
  customerId: string | null;
  customerName: string | null;
  caller?: TicketCaller;
  reason: string;
  summary: string;
  priority: "normal" | "high";
  status: "open" | "replied" | "resolved";
  sessionId: string;
  createdAt: string;
  humanTakeover: boolean;
  replies: TicketReply[];
}

// Knowing an order ID and email only verifies the order, so a ticket moves to a new chat only
// when the channel identifies the same caller; otherwise it stays with the original chat.
function isSameCaller(a: TicketCaller | undefined, b: TicketCaller | undefined): boolean {
  if (!a || !b) return false;
  if (a.email && b.email && a.email.toLowerCase() === b.email.toLowerCase()) return true;
  const phoneA = a.phone?.replace(/\D/g, "");
  if (phoneA && phoneA === b.phone?.replace(/\D/g, "")) return true;
  return Boolean(
    a.principalId && a.issuer && a.principalId === b.principalId && a.issuer === b.issuer,
  );
}

export async function listTickets(): Promise<EscalationTicket[]> {
  const snapshot = await loadDemoStore();
  return Object.values(snapshot.tickets).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

export async function getTicket(ticketId: string): Promise<EscalationTicket | undefined> {
  const normalized = ticketId.trim().toUpperCase();
  const snapshot = await loadDemoStore();
  return Object.values(snapshot.tickets).find(
    (ticket) => ticket.ticketId.toUpperCase() === normalized,
  );
}

export async function upsertTicket(input: {
  orderId: string | null;
  customerId: string | null;
  caller?: TicketCaller;
  reason: string;
  summary: string;
  priority: "normal" | "high";
  sessionId: string;
}): Promise<{ ticket: EscalationTicket; created: boolean; sameOwner: boolean }> {
  const normalizedOrderId = input.orderId ? normalizeOrderId(input.orderId) : null;
  const customer = input.customerId ? await findCustomerById(input.customerId) : undefined;
  const hasCaller = Boolean(input.caller && Object.keys(input.caller).length > 0);

  return updateDemoStore<{ ticket: EscalationTicket; created: boolean; sameOwner: boolean }>(
    (snapshot) => {
      const key = normalizedOrderId ?? `general:${input.sessionId}`;
      const existing = snapshot.tickets[key];
      if (existing && existing.status !== "resolved") {
        const sameSession = existing.sessionId === input.sessionId;
        const sameCaller = isSameCaller(existing.caller, input.caller);
        if (!sameSession && sameCaller) {
          const updated: EscalationTicket = {
            ...existing,
            sessionId: input.sessionId,
          };
          if (hasCaller && input.caller) updated.caller = input.caller;
          snapshot.tickets[key] = updated;
          return { result: { ticket: updated, created: false, sameOwner: true }, dirty: true };
        }
        return {
          result: { ticket: existing, created: false, sameOwner: sameSession || sameCaller },
          dirty: false,
        };
      }

      const suffix = normalizedOrderId
        ? normalizedOrderId.replace(/^FM-/, "")
        : randomUUID().slice(0, 8).toUpperCase();

      const ticket: EscalationTicket = {
        ticketId: `SUP-${suffix}`,
        orderId: normalizedOrderId,
        customerId: input.customerId,
        customerName: customer?.name ?? input.caller?.email ?? input.caller?.phone ?? null,
        reason: input.reason,
        summary: input.summary,
        priority: input.priority,
        status: "open",
        sessionId: input.sessionId,
        createdAt: new Date().toISOString(),
        humanTakeover: false,
        replies: [],
      };
      if (hasCaller && input.caller) ticket.caller = input.caller;

      snapshot.tickets[key] = ticket;
      return { result: { ticket, created: true, sameOwner: true } };
    },
  );
}

export async function addSpecialistReply(
  ticketId: string,
  message: string,
  options?: { author?: string; resolve?: boolean },
): Promise<EscalationTicket | undefined> {
  const normalizedTicketId = ticketId.trim().toUpperCase();
  return updateDemoStore((snapshot) => {
    const entry = Object.entries(snapshot.tickets).find(
      ([, ticket]) => ticket.ticketId.toUpperCase() === normalizedTicketId,
    );
    if (!entry) return { result: undefined, dirty: false };

    const [key, ticket] = entry;
    const reply: TicketReply = {
      id: randomUUID(),
      author: options?.author ?? "Support Specialist",
      message: message.trim(),
      sentAt: new Date().toISOString(),
    };
    const updated: EscalationTicket = {
      ...ticket,
      status: options?.resolve ? "resolved" : "replied",
      humanTakeover: options?.resolve ? false : true,
      replies: [...ticket.replies, reply],
    };
    snapshot.tickets[key] = updated;
    return { result: updated };
  });
}

export async function setTicketResolved(
  ticketId: string,
  resolved: boolean,
): Promise<EscalationTicket | undefined> {
  const normalizedTicketId = ticketId.trim().toUpperCase();
  return updateDemoStore((snapshot) => {
    const entry = Object.entries(snapshot.tickets).find(
      ([, ticket]) => ticket.ticketId.toUpperCase() === normalizedTicketId,
    );
    if (!entry) return { result: undefined, dirty: false };

    const [key, ticket] = entry;
    const nextStatus: EscalationTicket["status"] = resolved
      ? "resolved"
      : ticket.replies.length > 0
        ? "replied"
        : "open";
    const updated: EscalationTicket = {
      ...ticket,
      status: nextStatus,
      humanTakeover: resolved ? false : Boolean(ticket.humanTakeover),
    };
    snapshot.tickets[key] = updated;
    return { result: updated };
  });
}

export async function setTicketHumanTakeover(
  ticketId: string,
  enabled: boolean,
): Promise<EscalationTicket | undefined> {
  const normalizedTicketId = ticketId.trim().toUpperCase();
  return updateDemoStore((snapshot) => {
    const entry = Object.entries(snapshot.tickets).find(
      ([, ticket]) => ticket.ticketId.toUpperCase() === normalizedTicketId,
    );
    if (!entry) return { result: undefined, dirty: false };

    const [key, ticket] = entry;
    const updated: EscalationTicket = {
      ...ticket,
      humanTakeover: enabled,
    };
    snapshot.tickets[key] = updated;
    return { result: updated };
  });
}

export async function isSessionUnderHumanTakeover(sessionId: string): Promise<boolean> {
  const snapshot = await loadDemoStore();
  return Object.values(snapshot.tickets).some(
    (ticket) =>
      ticket.sessionId === sessionId &&
      ticket.status !== "resolved" &&
      Boolean(ticket.humanTakeover),
  );
}

export async function onCustomerMessage(input: {
  sessionId: string;
  text: string;
  at?: string;
}): Promise<{ humanTakeover: boolean }> {
  return updateDemoStore((snapshot) => {
    let humanTakeover = false;
    let dirty = false;

    for (const [key, ticket] of Object.entries(snapshot.tickets)) {
      if (ticket.sessionId !== input.sessionId || ticket.status === "resolved") continue;
      if (ticket.humanTakeover) humanTakeover = true;
      if (ticket.status === "replied") {
        snapshot.tickets[key] = { ...ticket, status: "open" };
        dirty = true;
      }
    }

    return { result: { humanTakeover }, dirty };
  });
}

export async function linkOrderSession(orderId: string, sessionId: string): Promise<void> {
  const normalized = normalizeOrderId(orderId);
  if (!(await orderExists(normalized))) return;
  await updateDemoStore((snapshot) => {
    if (snapshot.orderSessions[normalized] === sessionId) {
      return { result: undefined, dirty: false };
    }
    snapshot.orderSessions[normalized] = sessionId;
    return { result: undefined };
  });
}

export async function getOrderSessionId(orderId: string): Promise<string | null> {
  const normalized = normalizeOrderId(orderId);
  const snapshot = await loadDemoStore();
  return snapshot.orderSessions[normalized] ?? null;
}

export async function getOrderTakeoverSessionIds(orderId: string): Promise<string[]> {
  const normalized = normalizeOrderId(orderId);
  const snapshot = await loadDemoStore();
  const activeTakeoverSessions = new Set<string>();
  for (const ticket of Object.values(snapshot.tickets)) {
    if (ticket.status !== "resolved" && ticket.humanTakeover) {
      activeTakeoverSessions.add(ticket.sessionId);
    }
  }

  const result = new Set<string>();
  const linkedSessionId = snapshot.orderSessions[normalized];
  if (linkedSessionId && activeTakeoverSessions.has(linkedSessionId)) {
    result.add(linkedSessionId);
  }
  for (const ticket of Object.values(snapshot.tickets)) {
    if (ticket.orderId === normalized && ticket.status !== "resolved" && ticket.humanTakeover) {
      result.add(ticket.sessionId);
    }
  }
  return [...result];
}
