import { randomUUID } from "node:crypto";

import { loadDemoStore, saveDemoStore } from "./demo-store.js";
import { findCustomerById, normalizeOrderId, orderExists } from "./orders.js";

export const SPECIALIST_CHANNEL = "channel:home";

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
}): Promise<{ ticket: EscalationTicket; created: boolean }> {
  const snapshot = await loadDemoStore();
  const key = input.orderId ? normalizeOrderId(input.orderId) : `general:${input.sessionId}`;
  const existing = snapshot.tickets[key];
  if (existing && existing.status !== "resolved") {
    return { ticket: existing, created: false };
  }

  const normalizedOrderId = input.orderId ? normalizeOrderId(input.orderId) : null;
  const customer = input.customerId ? await findCustomerById(input.customerId) : undefined;
  const suffix = normalizedOrderId
    ? normalizedOrderId.replace(/^FM-/, "")
    : String(Object.keys(snapshot.tickets).length + 1).padStart(4, "0");

  const ticket: EscalationTicket = {
    ticketId: `SUP-${suffix}`,
    orderId: normalizedOrderId,
    customerId: input.customerId,
    customerName: customer?.name ?? input.caller?.email ?? input.caller?.phone ?? null,
    ...(input.caller && Object.keys(input.caller).length > 0 ? { caller: input.caller } : {}),
    reason: input.reason,
    summary: input.summary,
    priority: input.priority,
    status: "open",
    sessionId: input.sessionId,
    createdAt: new Date().toISOString(),
    humanTakeover: false,
    replies: [],
  };

  snapshot.tickets[key] = ticket;
  await saveDemoStore(snapshot);
  return { ticket, created: true };
}

export async function addSpecialistReply(
  ticketId: string,
  message: string,
  options?: { author?: string; resolve?: boolean },
): Promise<EscalationTicket | undefined> {
  const normalizedTicketId = ticketId.trim().toUpperCase();
  const snapshot = await loadDemoStore();
  const entry = Object.entries(snapshot.tickets).find(
    ([, ticket]) => ticket.ticketId.toUpperCase() === normalizedTicketId,
  );
  if (!entry) return undefined;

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
  await saveDemoStore(snapshot);
  return updated;
}

export async function setTicketResolved(
  ticketId: string,
  resolved: boolean,
): Promise<EscalationTicket | undefined> {
  const normalizedTicketId = ticketId.trim().toUpperCase();
  const snapshot = await loadDemoStore();
  const entry = Object.entries(snapshot.tickets).find(
    ([, ticket]) => ticket.ticketId.toUpperCase() === normalizedTicketId,
  );
  if (!entry) return undefined;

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
  await saveDemoStore(snapshot);
  return updated;
}

export async function setTicketHumanTakeover(
  ticketId: string,
  enabled: boolean,
): Promise<EscalationTicket | undefined> {
  const normalizedTicketId = ticketId.trim().toUpperCase();
  const snapshot = await loadDemoStore();
  const entry = Object.entries(snapshot.tickets).find(
    ([, ticket]) => ticket.ticketId.toUpperCase() === normalizedTicketId,
  );
  if (!entry) return undefined;

  const [key, ticket] = entry;
  const updated: EscalationTicket = {
    ...ticket,
    humanTakeover: enabled,
  };
  snapshot.tickets[key] = updated;
  await saveDemoStore(snapshot);
  return updated;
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
  const snapshot = await loadDemoStore();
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

  if (dirty) {
    await saveDemoStore(snapshot);
  }
  return { humanTakeover };
}

export async function linkOrderSession(orderId: string, sessionId: string): Promise<void> {
  const normalized = normalizeOrderId(orderId);
  if (!(await orderExists(normalized))) return;
  const snapshot = await loadDemoStore();
  if (snapshot.orderSessions[normalized] === sessionId) return;
  snapshot.orderSessions[normalized] = sessionId;
  await saveDemoStore(snapshot);
}

export async function getOrderSessionId(orderId: string): Promise<string | null> {
  const normalized = normalizeOrderId(orderId);
  const snapshot = await loadDemoStore();
  return snapshot.orderSessions[normalized] ?? null;
}
