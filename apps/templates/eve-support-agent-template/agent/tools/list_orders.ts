import { defineDynamic, defineTool } from "eve/tools";
import { z } from "zod";

import { formatMoney, listOrdersForCustomer } from "../lib/orders.js";
import { getVerifiedCustomerId, supportSession } from "../lib/session.js";

export default defineDynamic(async (ctx) => {
  const customerId = await ctx.memo(["verified-customer", ctx.turn?.id ?? null], () =>
    getVerifiedCustomerId(ctx.session.auth.current),
  );
  if (!customerId) return null;

  return defineTool({
    description: "List all Fieldmade orders belonging to the verified customer in this session.",
    inputSchema: z.object({}),
    async execute() {
      const state = supportSession.get();
      const orders = await listOrdersForCustomer(customerId);
      return {
        orders: orders.map((order) => ({
          id: order.id,
          status: order.status,
          total: formatMoney(order.totalCents),
          items: order.items.map((item) => item.name),
          lastScan: order.lastScan ?? null,
          active: order.id === state.activeOrderId,
        })),
      };
    },
  });
});
