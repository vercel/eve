import { defineTool } from "eve/tools";
import { z } from "zod";

import { upsertTicket } from "../lib/helpdesk.js";
import {
  extractCallerIdentity,
  getVerifiedCustomerId,
  loadActiveVerifiedOrder,
} from "../lib/session.js";

export default defineTool({
  description:
    "Create an idempotent human support ticket for exceptions (damaged/defective items, carrier delay credits, policy overrides, or when the customer asks for a human). Returns the existing ticket if already created for the active order.",
  inputSchema: z.object({
    reason: z
      .enum([
        "damaged_or_defective",
        "shipping_delay_credit",
        "missing_package",
        "policy_exception",
        "billing_issue",
        "human_requested",
      ])
      .describe("Primary reason for escalating to a human specialist."),
    summary: z
      .string()
      .min(1)
      .max(600)
      .describe("Concise factual summary of the customer's issue and what they requested."),
    priority: z.enum(["normal", "high"]).default("normal"),
  }),
  async execute({ reason, summary, priority }, ctx) {
    const activeOrder = await loadActiveVerifiedOrder();
    const customerId = await getVerifiedCustomerId(ctx.session.auth.current);
    const caller = extractCallerIdentity(ctx.session.auth.current);
    const { ticket, created, sameOwner } = await upsertTicket({
      orderId: activeOrder?.id ?? null,
      customerId,
      caller,
      reason,
      summary,
      priority,
      sessionId: ctx.session.id,
    });

    if (!created) {
      if (!sameOwner) {
        return {
          created: false,
          alreadyExisted: true,
          ticket: {
            ticketId: ticket.ticketId,
            orderId: ticket.orderId,
            status: ticket.status,
          },
          message: `A support ticket is already open for ${ticket.orderId ?? "this order"}. A support specialist will follow up in the original conversation.`,
        };
      }
      return {
        created: false,
        alreadyExisted: true,
        ticket: {
          ticketId: ticket.ticketId,
          orderId: ticket.orderId,
          reason: ticket.reason,
          summary: ticket.summary,
          priority: ticket.priority,
          status: ticket.status,
          createdAt: ticket.createdAt,
        },
        message: `Ticket ${ticket.ticketId} is already open for ${ticket.orderId ?? "this conversation"}. A support specialist has your details and will follow up shortly.`,
      };
    }

    return {
      created: true,
      alreadyExisted: false,
      ticket: {
        ticketId: ticket.ticketId,
        orderId: ticket.orderId,
        reason: ticket.reason,
        summary: ticket.summary,
        priority: ticket.priority,
        status: ticket.status,
        createdAt: ticket.createdAt,
      },
      message: `Created support ticket ${ticket.ticketId}${ticket.orderId ? ` for order ${ticket.orderId}` : ""}. A specialist will follow up shortly.`,
    };
  },
});
