// Serves the template's real Store Ops Dashboard for screenshots without
// running an agent: the HTML comes from agent/lib/dashboard.ts and
// /dashboard/state is built by the same adapters agent/channels/home.ts uses,
// over the seeded store. Transcripts are scripted, since no session exists.
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";

import { STORE_PATH } from "./store-path.mjs";

process.env.SUPPORT_STORE_PATH = STORE_PATH;
delete process.env.BLOB_READ_WRITE_TOKEN;

const { renderDashboardHtml } = await import("../../../agent/lib/dashboard.js");
const { getDemoStorageMode } = await import("../../../agent/lib/demo-store.js");
const { getOrderSessionId, listTickets } = await import("../../../agent/lib/helpdesk.js");
const { findCustomerById, formatMoney, listAllOrders } =
  await import("../../../agent/lib/orders.js");
const { canCancelOrder, canReturnOrder } = await import("../../../agent/lib/policy.js");

export const PORT = Number(process.env.PORT ?? 4100);

const ago = (min: number) => new Date(Date.now() - min * 60_000).toISOString();

/** SUP-1049's conversation, matching the README's takeover screenshot. */
const devon = [
  { role: "customer", text: "My order arrived crushed", at: ago(19) },
  {
    role: "agent",
    text: "Sorry, Devon! The Archive Sample Pack (FM-1049) is final sale, but damage is an exception. I've opened SUP-1049 for a specialist.",
    at: ago(18),
  },
  {
    role: "specialist",
    text: "Hi Devon, Priya here. A free replacement ships today. No need to send the damaged one back.",
    at: ago(6),
  },
  { role: "customer", text: "Amazing, thank you!", at: ago(5) },
];
const transcripts: Record<string, typeof devon> = { "SUP-1049": devon, "FM-1049": devon };

async function dashboardState() {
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
          hasActiveChat: Boolean(linkedSessionId ?? ticket?.sessionId),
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
  const tickets = allTickets.map((t) => ({
    ticketId: t.ticketId,
    orderId: t.orderId,
    customerName: t.customerName,
    reason: t.reason,
    summary: t.summary,
    status: t.status,
    humanTakeover: Boolean(t.humanTakeover && t.status !== "resolved"),
    hasLiveSession: Boolean(t.sessionId),
    createdAt: t.createdAt,
    replies: t.replies,
  }));
  return { storageMode: getDemoStorageMode(), orders: formattedOrders, tickets };
}

async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const url = new URL(req.url ?? "/", "http://localhost");
  const json = (body: unknown) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(body));
  };
  if (url.pathname === "/dashboard") {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(renderDashboardHtml());
    return;
  }
  if (url.pathname === "/dashboard/state") return json(await dashboardState());
  const match = url.pathname.match(/^\/dashboard\/(orders|tickets)\/([^/]+)\/transcript$/);
  if (match) {
    let id: string;
    try {
      id = decodeURIComponent(match[2]);
    } catch {
      res.writeHead(400);
      res.end();
      return;
    }
    const all = transcripts[id] ?? [];
    const after = Number(url.searchParams.get("after") ?? 0) || 0;
    return json({
      ticketId: match[1] === "tickets" ? id : null,
      orderId: id,
      status: "replied",
      customerName: "Devon Brooks",
      total: all.length,
      after,
      messages: all.slice(after),
    });
  }
  res.writeHead(404);
  res.end();
}

createServer((req, res) => {
  handle(req, res).catch(() => {
    if (!res.headersSent) res.writeHead(500);
    res.end();
  });
}).listen(PORT, "127.0.0.1", () => console.log(`Dashboard at http://127.0.0.1:${PORT}/dashboard`));
