import { connect } from "@vercel/connect/eve";
import { defineMcpClientConnection } from "eve/connections";

const READ_ONLY_TOOLS = new Set([
  "ask_business",
  "get_account",
  "get_cart",
  "get_checkout",
  "get_order",
  "get_product",
  "lookup_catalog",
  "lookup_locations",
  "search_catalog",
  "search_locations",
  "search_orders",
]);

export default defineMcpClientConnection({
  url: "https://mcp.shop.com",
  description:
    "Shop: find products, manage carts, orders and delegated budgets, and approve purchases with saved cards.",
  auth: connect("shop"),
  approval: ({ toolName }) =>
    READ_ONLY_TOOLS.has(toolName.split("__").pop() ?? toolName)
      ? "not-applicable"
      : "user-approval",
});
