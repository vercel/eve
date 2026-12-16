import type { Order } from "./orders.js";

export const RETURN_WINDOW_DAYS = 30;

export type PolicyCheck = { eligible: true } | { eligible: false; reason: string };

export function canCancelOrder(order: Order): Promise<PolicyCheck> | PolicyCheck {
  if (order.status === "cancelled") {
    return { eligible: false, reason: `Order ${order.id} is already cancelled.` };
  }
  if (order.status !== "processing") {
    return {
      eligible: false,
      reason: `Order ${order.id} has already shipped (${order.status}) and cannot be cancelled.`,
    };
  }
  return { eligible: true };
}

export function canReturnOrder(order: Order): Promise<PolicyCheck> | PolicyCheck {
  if (order.returnId) {
    return {
      eligible: false,
      reason: `A return (${order.returnId}) is already open for order ${order.id}.`,
    };
  }
  if (order.status !== "delivered") {
    return {
      eligible: false,
      reason: `Order ${order.id} is ${order.status} and cannot be returned until delivered.`,
    };
  }
  const days = order.daysSinceDelivery ?? 0;
  if (days > RETURN_WINDOW_DAYS) {
    return {
      eligible: false,
      reason: `Order ${order.id} was delivered ${days} days ago, outside the ${RETURN_WINDOW_DAYS}-day return window.`,
    };
  }
  if (!order.items.some((item) => !item.finalSale)) {
    return {
      eligible: false,
      reason: `All items on order ${order.id} are final sale and ineligible for standard returns.`,
    };
  }
  return { eligible: true };
}
