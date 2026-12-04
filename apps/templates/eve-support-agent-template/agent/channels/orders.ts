import { randomUUID, timingSafeEqual } from "node:crypto";
import { defineChannel, POST } from "eve/channels";
import { z } from "zod";

import { normalizeOrderId, orderExists, recordCarrierUpdate } from "../lib/orders.js";
import { hasVerifiedOrderAccess } from "../lib/session.js";
import { formatOrderUpdatePrompt } from "../lib/specialist.js";

const orderEventPayloadSchema = z.object({
  orderId: z.string().min(1).max(32),
  status: z.enum(["processing", "in_transit", "delivered"]),
  note: z.string().min(1).max(500),
  eta: z.string().max(120).optional(),
  delayedBusinessDays: z.number().int().min(0).max(60).optional(),
  eventId: z.string().min(1).max(128).optional(),
});

function isLocalDev(): boolean {
  return process.env.NODE_ENV !== "production" && !process.env.VERCEL;
}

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
  const a = Buffer.from(provided);
  const b = Buffer.from(expected);
  if (a.length === b.length && timingSafeEqual(a, b)) {
    return { ok: true };
  }
  return { ok: false, status: 401, error: "Unauthorized" };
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
      onEvent({ event, subscription }) {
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
    POST("/eve/v1/orders/events", async (request, { experimental }) => {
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

      const orderId = normalizeOrderId(parsed.data.orderId);
      if (!(await orderExists(orderId))) {
        return Response.json({ error: `Unknown order ${orderId}` }, { status: 404 });
      }

      await recordCarrierUpdate(orderId, {
        status: parsed.data.status,
        lastScan: parsed.data.note,
        eta: parsed.data.eta,
        delayedBusinessDays: parsed.data.delayedBusinessDays,
      });

      const eventData: {
        orderId: string;
        status: "processing" | "in_transit" | "delivered";
        note: string;
        eta?: string;
      } = {
        orderId,
        status: parsed.data.status,
        note: parsed.data.note,
      };
      if (parsed.data.eta !== undefined) eventData.eta = parsed.data.eta;

      const notifiedSubscribers = await experimental.subscriptions.emit(
        "order.updated",
        { orderId },
        {
          id: parsed.data.eventId ?? randomUUID(),
          data: eventData,
        },
      );

      return Response.json({
        ok: true,
        orderId,
        status: parsed.data.status,
        notifiedSubscribers,
      });
    }),
  ],
});
