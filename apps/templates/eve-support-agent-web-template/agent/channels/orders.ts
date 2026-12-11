import { randomUUID } from "node:crypto";
import { defineChannel, POST } from "eve/channels";
import { SessionNotActiveError, type Session } from "eve/sessions";
import { z } from "zod";

import { isLocalDev, requireDashboardMutation, timingSafeMatch } from "../lib/dashboard-auth.js";
import { getOrderTakeoverSessionIds, isSessionUnderHumanTakeover } from "../lib/helpdesk.js";
import { formatOrderUpdateMessage, formatOrderUpdatePrompt } from "../lib/order-updates.js";
import { normalizeOrderId, orderExists, recordCarrierUpdate } from "../lib/orders.js";
import { hasVerifiedOrderAccess } from "../lib/session.js";

const orderUpdateFieldsSchema = z.object({
  status: z.enum(["processing", "in_transit", "delivered"]),
  note: z.string().min(1).max(500),
  eta: z.string().max(120).optional(),
  delayedBusinessDays: z.number().int().min(0).max(60).optional(),
  eventId: z.string().min(1).max(128).optional(),
});

// Webhook senders retry, so each event needs a stable ID for eve and Session.reply() to dedupe.
const orderEventPayloadSchema = orderUpdateFieldsSchema.extend({
  orderId: z.string().min(1).max(32),
  eventId: z.string().min(1).max(128),
});

function checkWebhookAuth(
  request: Request,
): { ok: true } | { ok: false; status: number; error: string } {
  const expected = process.env.ORDER_WEBHOOK_SECRET?.trim();
  if (!expected) {
    if (isLocalDev()) return { ok: true };
    return {
      ok: false,
      status: 503,
      error: "ORDER_WEBHOOK_SECRET must be set to accept order webhooks in production.",
    };
  }
  const provided =
    request.headers.get("x-order-webhook-secret") ??
    request.headers.get("authorization")?.replace(/^Bearer\s+/i, "") ??
    "";
  if (provided && timingSafeMatch(provided, expected)) {
    return { ok: true };
  }
  return { ok: false, status: 401, error: "Unauthorized" };
}

async function applyAndEmitOrderEvent(
  input: z.infer<typeof orderEventPayloadSchema>,
  emit: (
    event: string,
    filter: { orderId: string },
    payload: {
      id: string;
      data: {
        orderId: string;
        status: "processing" | "in_transit" | "delivered";
        note: string;
        eta?: string;
      };
    },
  ) => Promise<boolean>,
  attachSession: (sessionId: string) => Session,
): Promise<Response> {
  const orderId = normalizeOrderId(input.orderId);
  if (!(await orderExists(orderId))) {
    return Response.json({ error: `Unknown order ${orderId}` }, { status: 404 });
  }

  await recordCarrierUpdate(orderId, {
    status: input.status,
    lastScan: input.note,
    eta: input.eta,
    delayedBusinessDays: input.delayedBusinessDays,
  });

  const eventData: {
    orderId: string;
    status: "processing" | "in_transit" | "delivered";
    note: string;
    eta?: string;
  } = {
    orderId,
    status: input.status,
    note: input.note,
  };
  if (input.eta !== undefined) eventData.eta = input.eta;

  const eventId = input.eventId;
  const notifiedSubscribers = await emit(
    "order.updated",
    { orderId },
    {
      id: eventId,
      data: eventData,
    },
  );

  if (notifiedSubscribers) {
    const takeoverSessionIds = await getOrderTakeoverSessionIds(orderId);
    if (takeoverSessionIds.length > 0) {
      const mechanicalMessage = formatOrderUpdateMessage(eventData);
      const results = await Promise.allSettled(
        takeoverSessionIds.map((sessionId) =>
          attachSession(sessionId).reply(mechanicalMessage, {
            auth: null,
            idempotencyKey: `order-update:${orderId}:${eventId}`,
          }),
        ),
      );
      // An ended session has no one to notify; any other failure asks the sender to retry.
      const failed = results.some(
        (result) =>
          result.status === "rejected" &&
          !(SessionNotActiveError.is(result.reason) && !result.reason.retryable),
      );
      if (failed) {
        return Response.json(
          { error: "Order update recorded, but a takeover notice failed. Retry the event." },
          { status: 502 },
        );
      }
    }
  }

  return Response.json(
    {
      ok: true,
      orderId,
      status: input.status,
      notifiedSubscribers,
    },
    { headers: { "cache-control": "no-store" } },
  );
}

export default defineChannel({
  experimental: {
    subscriptions: {
      catalog: () => [
        {
          name: "order.updated",
          description:
            "Carrier scan, shipment status change, or delivery update for a verified order.",
          inputSchema: z.strictObject({
            orderId: z.string().describe("Uppercase Fieldmade order ID, such as FM-1042."),
          }),
        },
      ],
      async onSubscribe({ subscription }) {
        const orderId = normalizeOrderId(String(subscription.input.orderId));
        if (!(await hasVerifiedOrderAccess(orderId))) {
          throw new Error(
            `Verify ownership of order ${orderId} with lookup_order before subscribing to updates.`,
          );
        }
        return { input: { orderId } };
      },
      async onEvent({ sessionId, event, subscription }) {
        if (await isSessionUnderHumanTakeover(sessionId)) {
          return null;
        }
        const orderId = String(subscription.input.orderId);
        const status = typeof event.data.status === "string" ? event.data.status : "updated";
        const note =
          typeof event.data.note === "string" ? event.data.note : "New carrier scan recorded.";
        const eta = typeof event.data.eta === "string" ? event.data.eta : undefined;
        return formatOrderUpdatePrompt({ orderId, status, note, eta });
      },
    },
  },
  routes: [
    POST("/eve/v1/orders/events", async (request, { attachSession, experimental }) => {
      const auth = checkWebhookAuth(request);
      if (!auth.ok) {
        return Response.json({ error: auth.error }, { status: auth.status });
      }

      let body: unknown;
      try {
        body = await request.json();
      } catch {
        return Response.json({ error: "Invalid JSON body" }, { status: 400 });
      }

      const parsed = orderEventPayloadSchema.safeParse(body);
      if (!parsed.success) {
        return Response.json({ error: "Invalid order event payload" }, { status: 400 });
      }

      return applyAndEmitOrderEvent(parsed.data, experimental.subscriptions.emit, attachSession);
    }),
    POST(
      "/dashboard/orders/:orderId/status",
      async (request, { attachSession, experimental, params }) => {
        const denied = requireDashboardMutation(request);
        if (denied) return denied;

        let body: unknown;
        try {
          body = await request.json();
        } catch {
          return Response.json({ error: "Invalid JSON body" }, { status: 400 });
        }

        const parsed = orderUpdateFieldsSchema.safeParse(body);
        if (!parsed.success) {
          return Response.json({ error: "Invalid order status update" }, { status: 400 });
        }

        return applyAndEmitOrderEvent(
          { ...parsed.data, orderId: params.orderId, eventId: parsed.data.eventId ?? randomUUID() },
          experimental.subscriptions.emit,
          attachSession,
        );
      },
    ),
  ],
});
