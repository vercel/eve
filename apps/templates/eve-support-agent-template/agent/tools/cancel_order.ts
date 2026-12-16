import { defineDynamic, defineTool } from "eve/tools";
import { z } from "zod";

import { cancelOrder, formatMoney, getOrder } from "../lib/orders.js";
import { canCancelOrder } from "../lib/policy.js";
import { loadActiveVerifiedOrder, supportSession } from "../lib/session.js";

export default defineDynamic(async (ctx) => {
  const state = supportSession.get();
  if (!state.customerId || !state.activeOrderId) return null;

  const activeOrderId = state.activeOrderId;
  const activeOrder = await ctx.memo(
    ["cancel-order", activeOrderId, ctx.turn?.id ?? null],
    async () => (await getOrder(activeOrderId)) ?? null,
  );
  if (!activeOrder || activeOrder.customerId !== state.customerId) return null;

  const check = await ctx.memo(["cancel-eligible", activeOrderId, ctx.turn?.id ?? null], () =>
    Promise.resolve(canCancelOrder(activeOrder)),
  );
  if (!check.eligible) return null;

  return defineTool({
    description: `Cancel the verified unshipped order ${activeOrder.id}.`,
    inputSchema: z.object({
      reason: z
        .string()
        .min(1)
        .max(300)
        .describe("Brief reason the customer requested cancellation."),
    }),
    async execute({ reason }) {
      const current = await loadActiveVerifiedOrder();
      if (!current) {
        return { cancelled: false, message: "No verified active order found in this session." };
      }
      const recheck = await canCancelOrder(current);
      if (!recheck.eligible) {
        return { cancelled: false, message: recheck.reason };
      }

      const updated = await cancelOrder(current.id, reason);
      if (!updated) {
        return { cancelled: false, message: `Order ${current.id} could not be cancelled.` };
      }

      return {
        cancelled: true,
        orderId: updated.id,
        refundAmount: formatMoney(updated.totalCents),
        message: `Order ${updated.id} has been cancelled before shipment. Your ${formatMoney(updated.totalCents)} authorization will be released within 3–5 business days.`,
      };
    },
  });
});
