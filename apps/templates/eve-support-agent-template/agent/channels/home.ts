import { randomUUID, timingSafeEqual } from "node:crypto";
import { defineChannel, GET, HEAD, POST } from "eve/channels";
import { z } from "zod";

import { renderDashboardHtml } from "../lib/dashboard.js";
import { getDemoStorageMode, resetDemoStore } from "../lib/demo-store.js";
import {
  addSpecialistReply,
  getOrderSessionId,
  getTicket,
  listTickets,
  setTicketHumanTakeover,
  setTicketResolved,
  SPECIALIST_CHANNEL,
  type TicketReply,
} from "../lib/helpdesk.js";
import { findCustomerById, formatMoney, listAllOrders, normalizeOrderId } from "../lib/orders.js";
import { canCancelOrder, canReturnOrder } from "../lib/policy.js";
import {
  extractTextFromParts,
  formatSpecialistRelayPrompt,
  isOrderUpdateSource,
  parseOrderUpdatePrompt,
  parseSpecialistPrompt,
} from "../lib/specialist.js";

const ticketReplySchema = z.object({
  message: z.string().trim().min(1).max(2000),
});

const ticketStatusSchema = z.object({
  resolved: z.boolean(),
});

const ticketTakeoverSchema = z.object({
  enabled: z.boolean(),
});

const orderStatusUpdateSchema = z.object({
  status: z.enum(["processing", "in_transit", "delivered"]),
  note: z.string().min(1).max(500),
  eta: z.string().max(120).optional(),
  delayedBusinessDays: z.number().int().min(0).max(60).optional(),
});

function isLocalDev(): boolean {
  return process.env.NODE_ENV !== "production" && !process.env.VERCEL;
}

function timingSafeMatch(provided: string, expected: string): boolean {
  const a = Buffer.from(provided);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

function extractDashboardToken(request: Request): string {
  const headerToken = request.headers.get("x-dashboard-secret");
  if (headerToken) return headerToken;

  const auth = request.headers.get("authorization") ?? "";
  if (/^Bearer\s+/i.test(auth)) {
    return auth.replace(/^Bearer\s+/i, "");
  }
  if (/^Basic\s+/i.test(auth)) {
    try {
      const decoded = Buffer.from(auth.replace(/^Basic\s+/i, ""), "base64").toString("utf8");
      const colon = decoded.indexOf(":");
      if (colon !== -1) return decoded.slice(colon + 1);
    } catch {
      return "";
    }
  }
  return "";
}

function requireDashboardAuth(request: Request, isHtml = false): Response | null {
  const expected = process.env.DASHBOARD_SECRET?.trim();
  if (!expected) {
    if (isLocalDev()) return null;
    return isHtml
      ? new Response("DASHBOARD_SECRET must be set to enable /dashboard in production.", {
          status: 503,
          headers: { "content-type": "text/plain; charset=utf-8" },
        })
      : Response.json(
          { error: "DASHBOARD_SECRET must be set to enable /dashboard in production." },
          { status: 503 },
        );
  }

  const provided = extractDashboardToken(request);
  if (provided && timingSafeMatch(provided, expected)) return null;

  const headers: Record<string, string> = {
    "www-authenticate": 'Basic realm="Fieldmade Store Ops"',
  };
  return isHtml
    ? new Response("Unauthorized", { status: 401, headers })
    : Response.json({ error: "Unauthorized" }, { status: 401, headers });
}

function isSameOriginRequest(request: Request): boolean {
  const fetchSite = request.headers.get("sec-fetch-site");
  if (fetchSite) return fetchSite === "same-origin" || fetchSite === "none";
  const origin = request.headers.get("origin");
  if (!origin) return true;
  const host = request.headers.get("x-forwarded-host") ?? request.headers.get("host");
  try {
    return new URL(origin).host === (host ?? new URL(request.url).host);
  } catch {
    return false;
  }
}

function requireDashboardMutation(request: Request): Response | null {
  const denied = requireDashboardAuth(request);
  if (denied) return denied;
  if (!isSameOriginRequest(request)) {
    return Response.json(
      { error: "Cross-site dashboard requests are not allowed." },
      { status: 403 },
    );
  }
  const contentType = request.headers.get("content-type") ?? "";
  if (!/^application\/json\b/i.test(contentType)) {
    return Response.json({ error: "Dashboard updates require a JSON body." }, { status: 415 });
  }
  return null;
}

const resetSchema = z.object({ confirm: z.literal(true) });

interface TranscriptEntry {
  role: "customer" | "agent" | "specialist" | "system";
  text: string;
  at?: string;
}

async function readTranscriptEvents(
  stream: AsyncIterable<{
    type: string;
    meta: { at: string };
    scope?: { turnId?: string };
    data: unknown;
  }>,
): Promise<TranscriptEntry[]> {
  const messages: TranscriptEntry[] = [];
  const sourceChannelByDeliveryId = new Map<string, string | undefined>();
  const specialistTurnIds = new Set<string>();
  const mechanicalOrderTurnText = new Map<string, string>();

  for await (const event of stream) {
    if (event.type === "delivery.admitted") {
      const data = event.data as { deliveryId?: string; source?: { channel?: string } };
      if (data.deliveryId) {
        sourceChannelByDeliveryId.set(data.deliveryId, data.source?.channel);
      }
    } else if (event.type === "delivery.consumed") {
      const data = event.data as { deliveryId?: string; turnId?: string; parts?: unknown };
      const turnId = data.turnId;
      const sourceChannel = data.deliveryId
        ? sourceChannelByDeliveryId.get(data.deliveryId)
        : undefined;
      const text = extractTextFromParts(data.parts);
      if (!text) continue;

      if (sourceChannel === SPECIALIST_CHANNEL) {
        const specialistMessage = parseSpecialistPrompt(text);
        if (specialistMessage !== null) {
          if (turnId) specialistTurnIds.add(turnId);
          messages.push({ role: "specialist", text: specialistMessage, at: event.meta.at });
          continue;
        }
      }

      if (isOrderUpdateSource(sourceChannel)) {
        const orderUpdate = parseOrderUpdatePrompt(text);
        if (orderUpdate !== null) {
          if (turnId) mechanicalOrderTurnText.set(turnId, orderUpdate.mechanicalMessage);
          messages.push({ role: "system", text: orderUpdate.systemLine, at: event.meta.at });
          continue;
        }
      }

      messages.push({ role: "customer", text, at: event.meta.at });
    } else if (event.type === "content.completed") {
      const data = event.data as { kind?: string; phase?: string; value?: unknown };
      if (data.kind !== "text") continue;
      if (data.phase === "narration") continue;
      const turnId = event.scope?.turnId;
      if (turnId && specialistTurnIds.has(turnId)) continue;
      const value = typeof data.value === "string" ? data.value.trim() : "";
      if (!value) continue;
      if (turnId && mechanicalOrderTurnText.get(turnId) === value) continue;
      messages.push({ role: "agent", text: value, at: event.meta.at });
    }
  }

  return messages;
}

function mergePendingReplies(
  messages: TranscriptEntry[],
  replies: readonly TicketReply[],
): TranscriptEntry[] {
  if (replies.length === 0) return messages;
  const streamCounts = new Map<string, number>();
  for (const m of messages) {
    if (m.role !== "specialist") continue;
    streamCounts.set(m.text, (streamCounts.get(m.text) ?? 0) + 1);
  }
  const merged = [...messages];
  for (const reply of replies) {
    const remaining = streamCounts.get(reply.message) ?? 0;
    if (remaining > 0) {
      streamCounts.set(reply.message, remaining - 1);
    } else {
      merged.push({
        role: "specialist",
        text: reply.message,
        at: reply.sentAt,
      });
    }
  }
  return merged;
}

export default defineChannel({
  routes: [
    HEAD("/", async () => new Response(null, { status: 200 })),
    GET("/", async () => new Response(null, { status: 302, headers: { location: "/dashboard" } })),
    GET("/dashboard", async (request) => {
      const denied = requireDashboardAuth(request, true);
      if (denied) return denied;
      return new Response(renderDashboardHtml(), {
        headers: { "content-type": "text/html; charset=utf-8" },
      });
    }),
    GET("/dashboard/state", async (request) => {
      const denied = requireDashboardAuth(request);
      if (denied) return denied;
      const [orders, allTickets] = await Promise.all([listAllOrders(), listTickets()]);

      const formattedOrders = await Promise.all(
        orders.map(async (order) => {
          const [customer, cancelCheck, returnCheck, linkedSessionId] = await Promise.all([
            findCustomerById(order.customerId),
            canCancelOrder(order),
            canReturnOrder(order),
            getOrderSessionId(order.id),
          ]);
          const ticket = allTickets.find((t) => t.orderId === order.id);
          const hasActiveChat = Boolean(linkedSessionId ?? ticket?.sessionId);
          return {
            id: order.id,
            status: order.status,
            customerName: customer?.name ?? order.customerId,
            customerEmail: customer?.email ?? "",
            customerAddress: customer?.address ?? "",
            total: formatMoney(order.totalCents),
            items: order.items.map((item) => ({
              sku: item.sku,
              name: item.name,
              quantity: item.quantity,
              price: formatMoney(item.priceCents),
              finalSale: Boolean(item.finalSale),
            })),
            carrier: order.carrier ?? null,
            trackingNumber: order.trackingNumber ?? null,
            lastScan: order.lastScan ?? null,
            eta: order.eta ?? null,
            delayedBusinessDays: order.delayedBusinessDays ?? 0,
            daysSinceDelivery: order.daysSinceDelivery ?? null,
            returnId: order.returnId ?? null,
            cancellationReason: order.cancellationReason ?? null,
            support: {
              hasActiveChat,
              ticketId: ticket?.ticketId ?? null,
              ticketStatus: ticket?.status ?? null,
              humanTakeover: Boolean(ticket?.humanTakeover && ticket.status !== "resolved"),
            },
            eligibility: {
              canCancel: cancelCheck.eligible,
              cancelReason: cancelCheck.eligible ? null : cancelCheck.reason,
              canReturn: returnCheck.eligible,
              returnReason: returnCheck.eligible ? null : returnCheck.reason,
            },
          };
        }),
      );

      const tickets = allTickets.map((ticket) => ({
        ticketId: ticket.ticketId,
        orderId: ticket.orderId,
        customerName: ticket.customerName,
        reason: ticket.reason,
        summary: ticket.summary,
        status: ticket.status,
        humanTakeover: Boolean(ticket.humanTakeover && ticket.status !== "resolved"),
        hasLiveSession: Boolean(ticket.sessionId),
        createdAt: ticket.createdAt,
        replies: ticket.replies,
      }));

      return Response.json(
        {
          storageMode: getDemoStorageMode(),
          orders: formattedOrders,
          tickets,
        },
        { headers: { "cache-control": "no-store" } },
      );
    }),
    GET("/dashboard/orders/:orderId/transcript", async (request, { attachSession, params }) => {
      const denied = requireDashboardAuth(request);
      if (denied) return denied;
      const orderId = normalizeOrderId(params.orderId);
      const [allTickets, linkedSessionId] = await Promise.all([
        listTickets(),
        getOrderSessionId(orderId),
      ]);
      const ticket = allTickets.find((t) => t.orderId === orderId);
      const sessionId = linkedSessionId ?? ticket?.sessionId ?? null;

      let messages: TranscriptEntry[] = [];
      if (sessionId) {
        try {
          const stream = attachSession(sessionId).stream({
            follow: false,
            signal: request.signal,
          });
          messages = await readTranscriptEvents(stream);
        } catch {
          // Return whatever is available if the session stream cannot be read.
        }
      }

      const allMessages = ticket ? mergePendingReplies(messages, ticket.replies) : messages;
      const afterParam = Number(new URL(request.url).searchParams.get("after") ?? "0");
      const after =
        Number.isInteger(afterParam) && afterParam > 0 && afterParam <= allMessages.length
          ? afterParam
          : 0;

      return Response.json(
        {
          orderId,
          ticketId: ticket?.ticketId ?? null,
          total: allMessages.length,
          after,
          messages: allMessages.slice(after),
        },
        { headers: { "cache-control": "no-store" } },
      );
    }),
    GET("/dashboard/tickets/:ticketId/transcript", async (request, { attachSession, params }) => {
      const denied = requireDashboardAuth(request);
      if (denied) return denied;
      const ticket = await getTicket(params.ticketId);
      if (!ticket) {
        return Response.json({ error: `Ticket ${params.ticketId} not found` }, { status: 404 });
      }

      let messages: TranscriptEntry[] = [];
      if (ticket.sessionId) {
        try {
          const stream = attachSession(ticket.sessionId).stream({
            follow: false,
            signal: request.signal,
          });
          messages = await readTranscriptEvents(stream);
        } catch {
          // Fall back to saved specialist replies if the session stream is unavailable.
        }
      }

      const allMessages = mergePendingReplies(messages, ticket.replies);
      const afterParam = Number(new URL(request.url).searchParams.get("after") ?? "0");
      const after =
        Number.isInteger(afterParam) && afterParam > 0 && afterParam <= allMessages.length
          ? afterParam
          : 0;

      return Response.json(
        {
          ticketId: ticket.ticketId,
          orderId: ticket.orderId,
          customerName: ticket.customerName,
          status: ticket.status,
          total: allMessages.length,
          after,
          messages: allMessages.slice(after),
        },
        { headers: { "cache-control": "no-store" } },
      );
    }),
    POST("/dashboard/tickets/:ticketId/reply", async (request, { attachSession, params }) => {
      const denied = requireDashboardMutation(request);
      if (denied) return denied;
      let body: unknown;
      try {
        body = await request.json();
      } catch {
        return Response.json({ error: "Invalid JSON body" }, { status: 400 });
      }

      const parsed = ticketReplySchema.safeParse(body);
      if (!parsed.success) {
        return Response.json({ error: "Reply message is required" }, { status: 400 });
      }

      const ticket = await addSpecialistReply(params.ticketId, parsed.data.message);
      if (!ticket) {
        return Response.json({ error: `Ticket ${params.ticketId} not found` }, { status: 404 });
      }

      const latestReply = ticket.replies[ticket.replies.length - 1];
      const replyKey = latestReply?.id ?? randomUUID();

      let deliveredToSession = false;
      let deliveryNote: string | null = null;

      if (ticket.sessionId) {
        try {
          await attachSession(ticket.sessionId).send(
            formatSpecialistRelayPrompt(ticket.ticketId, ticket.orderId, parsed.data.message),
            {
              auth: null,
              turnPolicy: "queue",
              idempotencyKey: `ticket-reply:${replyKey}`,
            },
          );
          deliveredToSession = true;
        } catch (error) {
          deliveryNote =
            error instanceof Error ? error.message : "Could not deliver reply to session.";
        }
      }

      return Response.json({
        ok: true,
        deliveredToSession,
        deliveryNote,
        ticket: {
          ticketId: ticket.ticketId,
          status: ticket.status,
          humanTakeover: Boolean(ticket.humanTakeover && ticket.status !== "resolved"),
          replies: ticket.replies,
        },
      });
    }),
    POST("/dashboard/tickets/:ticketId/status", async (request, { params }) => {
      const denied = requireDashboardMutation(request);
      if (denied) return denied;
      let body: unknown;
      try {
        body = await request.json();
      } catch {
        return Response.json({ error: "Invalid JSON body" }, { status: 400 });
      }
      const parsed = ticketStatusSchema.safeParse(body);
      if (!parsed.success) {
        return Response.json({ error: "resolved boolean is required" }, { status: 400 });
      }
      const ticket = await setTicketResolved(params.ticketId, parsed.data.resolved);
      if (!ticket) {
        return Response.json({ error: `Ticket ${params.ticketId} not found` }, { status: 404 });
      }
      return Response.json({
        ok: true,
        ticket: {
          ticketId: ticket.ticketId,
          status: ticket.status,
          humanTakeover: Boolean(ticket.humanTakeover && ticket.status !== "resolved"),
        },
      });
    }),
    POST("/dashboard/tickets/:ticketId/takeover", async (request, { params }) => {
      const denied = requireDashboardMutation(request);
      if (denied) return denied;
      let body: unknown;
      try {
        body = await request.json();
      } catch {
        return Response.json({ error: "Invalid JSON body" }, { status: 400 });
      }
      const parsed = ticketTakeoverSchema.safeParse(body);
      if (!parsed.success) {
        return Response.json({ error: "enabled boolean is required" }, { status: 400 });
      }
      const ticket = await setTicketHumanTakeover(params.ticketId, parsed.data.enabled);
      if (!ticket) {
        return Response.json({ error: `Ticket ${params.ticketId} not found` }, { status: 404 });
      }
      return Response.json({
        ok: true,
        ticket: {
          ticketId: ticket.ticketId,
          status: ticket.status,
          humanTakeover: Boolean(ticket.humanTakeover && ticket.status !== "resolved"),
        },
      });
    }),
    POST("/dashboard/orders/:orderId/status", async (request, { params }) => {
      const denied = requireDashboardMutation(request);
      if (denied) return denied;
      let body: unknown;
      try {
        body = await request.json();
      } catch {
        return Response.json({ error: "Invalid JSON body" }, { status: 400 });
      }
      const parsed = orderStatusUpdateSchema.safeParse(body);
      if (!parsed.success) {
        return Response.json({ error: "Invalid order status update" }, { status: 400 });
      }

      const headers: Record<string, string> = { "content-type": "application/json" };
      const webhookSecret = process.env.ORDER_WEBHOOK_SECRET?.trim();
      if (webhookSecret) headers["x-order-webhook-secret"] = webhookSecret;
      const cookie = request.headers.get("cookie");
      if (cookie) headers.cookie = cookie;
      const bypass = request.headers.get("x-vercel-protection-bypass");
      if (bypass) headers["x-vercel-protection-bypass"] = bypass;

      const upstream = await fetch(new URL("/eve/v1/orders/events", request.url), {
        method: "POST",
        headers,
        body: JSON.stringify({
          orderId: normalizeOrderId(params.orderId),
          ...parsed.data,
        }),
        signal: request.signal,
      });
      const text = await upstream.text();
      return new Response(text, {
        status: upstream.status,
        headers: {
          "content-type": upstream.headers.get("content-type") ?? "application/json",
          "cache-control": "no-store",
        },
      });
    }),
    POST("/dashboard/reset", async (request) => {
      const denied = requireDashboardMutation(request);
      if (denied) return denied;
      let body: unknown;
      try {
        body = await request.json();
      } catch {
        return Response.json({ error: "Invalid JSON body" }, { status: 400 });
      }
      if (!resetSchema.safeParse(body).success) {
        return Response.json({ error: 'Send { "confirm": true } to reset.' }, { status: 400 });
      }
      await resetDemoStore();
      return Response.json({ ok: true });
    }),
  ],
});
