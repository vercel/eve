import { defineDynamic, defineTool } from "eve/tools";
import { z } from "zod";

import { createReturn, formatMoney, getOrder } from "../lib/orders.js";
import { canReturnOrder } from "../lib/policy.js";
import { loadActiveVerifiedOrder, supportSession } from "../lib/session.js";

export default defineDynamic(async (ctx) => {
  const state = supportSession.get();
  if (!state.customerId || !state.activeOrderId) return null;

  const activeOrderId = state.activeOrderId;
  const activeOrder = await ctx.memo(
    ["request-return", activeOrderId, ctx.turn?.id ?? null],
    async () => (await getOrder(activeOrderId)) ?? null,
  );
  if (!activeOrder || activeOrder.customerId !== state.customerId) return null;

  const check = await ctx.memo(["return-eligible", activeOrderId, ctx.turn?.id ?? null], () =>
    Promise.resolve(canReturnOrder(activeOrder)),
  );
  if (!check.eligible) return null;

  return defineTool({
    description: `Start a return authorization for eligible delivered order ${activeOrder.id}.`,
    inputSchema: z.object({
      reason: z.string().min(1).max(300).describe("Reason for returning the item(s)."),
    }),
    async execute({ reason }) {
      const current = await loadActiveVerifiedOrder();
      if (!current) {
        return { created: false, message: "No verified active order found in this session." };
      }
      const recheck = await canReturnOrder(current);
      if (!recheck.eligible) {
        return { created: false, message: recheck.reason };
      }

      const returnableItems = current.items.filter((item) => !item.finalSale);
      const returnableSkus = returnableItems.map((item) => item.sku);
      const refundCents = returnableItems.reduce(
        (sum, item) => sum + item.priceCents * item.quantity,
        0,
      );

      const result = await createReturn(current.id, {
        items: returnableSkus,
        reason,
      });
      if (!result) {
        return { created: false, message: `Return could not be created for order ${current.id}.` };
      }

      return {
        created: true,
        returnId: result.returnId,
        orderId: result.order.id,
        items: returnableSkus,
        refundAmount: formatMoney(refundCents),
        message: `Return ${result.returnId} is approved for order ${result.order.id}. A prepaid return label has been emailed to you; refunds post within 5–7 business days of carrier scan.`,
      };
    },
  });
});
