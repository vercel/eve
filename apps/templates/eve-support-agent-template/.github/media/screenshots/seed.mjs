// Seeds the demo store with the state the README screenshots show: FM-1042
// delivered, FM-1055 cancelled, and two escalations (SUP-1049 taken over by a
// specialist, SUP-1042 resolved). Written to the file server.ts points the
// template's demo store at, never to the template's own .eve/ state.
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

import { STORE_PATH } from "./store-path.mjs";

const ago = (min) => new Date(Date.now() - min * 60_000).toISOString();

const store = {
  version: 1,
  orderOverrides: {
    "FM-1042": {
      status: "delivered",
      lastScan: "Delivered — left at front porch",
      daysSinceDelivery: 0,
      delayedBusinessDays: 0,
      eta: "",
    },
    "FM-1055": {
      status: "cancelled",
      lastScan: "Cancelled before shipment",
      eta: "",
      cancellationReason: "Ordered the wrong mugs",
    },
  },
  orderSessions: { "FM-1042": "sess_maya", "FM-1055": "sess_maya", "FM-1049": "sess_devon" },
  tickets: {
    "FM-1049": {
      ticketId: "SUP-1049",
      orderId: "FM-1049",
      customerId: "cust_devon",
      customerName: "Devon Brooks",
      reason: "damaged_or_defective",
      summary:
        "Archive Sample Pack (final sale) arrived crushed. Customer is asking for a replacement.",
      priority: "high",
      status: "replied",
      sessionId: "sess_devon",
      createdAt: ago(18),
      humanTakeover: true,
      replies: [
        {
          id: "r1",
          author: "Support Specialist",
          message:
            "Hi Devon, Priya here. A free replacement ships today. No need to send the damaged one back.",
          sentAt: ago(6),
        },
      ],
    },
    "FM-1042": {
      ticketId: "SUP-1042",
      orderId: "FM-1042",
      customerId: "cust_maya",
      customerName: "Maya Lin",
      reason: "shipping_delay_credit",
      summary:
        "UPS weather hold put FM-1042 4 business days late. Customer qualifies for the $15 shipping credit.",
      priority: "high",
      status: "resolved",
      sessionId: "sess_maya",
      createdAt: ago(240),
      humanTakeover: false,
      replies: [],
    },
  },
};

mkdirSync(dirname(STORE_PATH), { recursive: true });
writeFileSync(STORE_PATH, JSON.stringify(store, null, 2));
