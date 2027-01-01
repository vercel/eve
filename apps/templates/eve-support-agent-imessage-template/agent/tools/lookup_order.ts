import { defineTool } from "eve/tools";
import { z } from "zod";

import { linkOrderSession } from "../lib/helpdesk.js";
import {
  findCustomerByEmail,
  findCustomerById,
  formatMoney,
  getOrder,
  normalizeOrderId,
} from "../lib/orders.js";
import { canCancelOrder, canReturnOrder } from "../lib/policy.js";
import { bindVerifiedOrder, getVerifiedCustomerId } from "../lib/session.js";

export default defineTool({
  description:
    "Verify a customer's order and load its live status, tracking details, and policy eligibility. Requires orderId and email unless the customer is already verified in this session or via channel auth.",
  inputSchema: z.object({
    orderId: z.string().min(1).describe("Fieldmade order number, such as FM-1042."),
    email: z
      .string()
      .email()
      .optional()
      .describe("Email address used on the order (required if not already verified)."),
  }),
  async execute({ orderId, email }, ctx) {
    const normalizedId = normalizeOrderId(orderId);
    const order = await getOrder(normalizedId);

    const verifiedCustomerId = await getVerifiedCustomerId(ctx.session.auth.current);
    const emailCustomer = email ? await findCustomerByEmail(email) : undefined;
    const callerCustomerId = verifiedCustomerId ?? emailCustomer?.id ?? null;

    if (!callerCustomerId) {
      return {
        verified: false,
        message: "Please provide the email address associated with this order so I can verify it.",
      };
    }

    if (!order || order.customerId !== callerCustomerId) {
      return {
        verified: false,
        message:
          "No matching order was found for those details. Double-check the order number and email address.",
      };
    }

    bindVerifiedOrder(callerCustomerId, order.id);
    await linkOrderSession(order.id, ctx.session.id);

    const customer = await findCustomerById(callerCustomerId);
    const [cancelCheck, returnCheck] = await Promise.all([
      canCancelOrder(order),
      canReturnOrder(order),
    ]);

    return {
      verified: true,
      customerName: customer?.name,
      order: {
        id: order.id,
        status: order.status,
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
      },
      eligibility: {
        canCancel: cancelCheck.eligible,
        cancelReason: cancelCheck.eligible ? null : cancelCheck.reason,
        canReturn: returnCheck.eligible,
        returnReason: returnCheck.eligible ? null : returnCheck.reason,
      },
    };
  },
});
