import { defineDynamic, defineTool } from "eve/tools";
import { z } from "zod";

import { formatMoney, listOrdersForCustomer } from "../lib/orders.js";
import { resolveChannelCustomer, supportSession } from "../lib/session.js";

export default defineDynamic(async (ctx) => {
  const customerId =
    supportSession.get().customerId ??
    (
      await ctx.memo(
        ["channel-customer", ctx.turn?.id ?? null],
        async () => (await resolveChannelCustomer(ctx.session.auth.current)) ?? null,
      )
    )?.id ??
    null;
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
