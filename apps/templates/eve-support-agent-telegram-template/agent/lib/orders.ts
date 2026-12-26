import {
  DEMO_CUSTOMERS,
  DEMO_ORDERS,
  loadDemoStore,
  updateDemoStore,
  type DemoOrderOverride,
  type DemoStoreSnapshot,
} from "./demo-store.js";

export type OrderStatus = "processing" | "in_transit" | "delivered" | "cancelled";

export interface OrderItem {
  sku: string;
  name: string;
  quantity: number;
  priceCents: number;
  finalSale?: boolean;
}

export interface Order {
  id: string;
  customerId: string;
  status: OrderStatus;
  items: OrderItem[];
  totalCents: number;
  carrier?: string;
  trackingNumber?: string;
  lastScan?: string;
  eta?: string;
  delayedBusinessDays?: number;
  daysSinceDelivery?: number;
  cancellationReason?: string;
  returnId?: string;
  returnReason?: string;
  returnItems?: string[];
}

export interface Customer {
  id: string;
  name: string;
  email: string;
  phone: string;
  address: string;
}

export interface CarrierUpdate {
  status: "processing" | "in_transit" | "delivered";
  lastScan: string;
  eta?: string;
  delayedBusinessDays?: number;
}

export function normalizeOrderId(orderId: string): string {
  return orderId.trim().toUpperCase();
}

export function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

export function normalizePhone(phone: string): string {
  return phone.replace(/[^\d+]/g, "");
}

export function formatMoney(cents: number): string {
  return `$${(cents / 100).toFixed(2)}`;
}

function resolveDemoOrder(orderId: string, snapshot: DemoStoreSnapshot): Order | undefined {
  const normalized = normalizeOrderId(orderId);
  const seed = DEMO_ORDERS.find((order) => order.id === normalized);
  if (!seed) return undefined;
  const override = snapshot.orderOverrides[normalized];
  if (!override) return { ...seed };
  const { eta, ...rest } = override;
  const merged: Order = { ...seed, ...rest };
  if (eta === null) {
    delete merged.eta;
  } else if (eta !== undefined) {
    merged.eta = eta;
  }
  return merged;
}

export async function findCustomerById(customerId: string): Promise<Customer | undefined> {
  return DEMO_CUSTOMERS.find((customer) => customer.id === customerId);
}

export async function findCustomerByEmail(email: string): Promise<Customer | undefined> {
  const normalized = normalizeEmail(email);
  return DEMO_CUSTOMERS.find((customer) => customer.email === normalized);
}

export async function findCustomerByPhone(phone: string): Promise<Customer | undefined> {
  const normalized = normalizePhone(phone);
  return DEMO_CUSTOMERS.find((customer) => normalizePhone(customer.phone) === normalized);
}

export async function orderExists(orderId: string): Promise<boolean> {
  const normalized = normalizeOrderId(orderId);
  return DEMO_ORDERS.some((order) => order.id === normalized);
}

export async function getOrder(orderId: string): Promise<Order | undefined> {
  const snapshot = await loadDemoStore();
  return resolveDemoOrder(orderId, snapshot);
}

export async function listAllOrders(): Promise<Order[]> {
  const snapshot = await loadDemoStore();
  return DEMO_ORDERS.map((order) => resolveDemoOrder(order.id, snapshot)).filter(
    (order): order is Order => order !== undefined,
  );
}

export async function listOrdersForCustomer(customerId: string): Promise<Order[]> {
  const snapshot = await loadDemoStore();
  return DEMO_ORDERS.filter((order) => order.customerId === customerId)
    .map((order) => resolveDemoOrder(order.id, snapshot))
    .filter((order): order is Order => order !== undefined);
}

async function patchDemoOrder(
  orderId: string,
  patch: DemoOrderOverride,
): Promise<Order | undefined> {
  const normalized = normalizeOrderId(orderId);
  if (!DEMO_ORDERS.some((order) => order.id === normalized)) return undefined;
  return updateDemoStore((snapshot) => {
    const previous = snapshot.orderOverrides[normalized] ?? {};
    snapshot.orderOverrides[normalized] = { ...previous, ...patch };
    return { result: resolveDemoOrder(normalized, snapshot) };
  });
}

export async function cancelOrder(orderId: string, reason: string): Promise<Order | undefined> {
  return patchDemoOrder(orderId, {
    status: "cancelled",
    lastScan: "Cancelled before shipment",
    eta: null,
    cancellationReason: reason,
  });
}

export async function createReturn(
  orderId: string,
  input: { items: string[]; reason: string },
): Promise<{ order: Order; returnId: string } | undefined> {
  const normalized = normalizeOrderId(orderId);
  const returnId = `RMA-${normalized.replace(/^FM-/, "")}`;
  const order = await patchDemoOrder(normalized, {
    returnId,
    returnReason: input.reason,
    returnItems: input.items,
  });
  if (!order) return undefined;
  return { order, returnId };
}

export async function recordCarrierUpdate(
  orderId: string,
  update: CarrierUpdate,
): Promise<Order | undefined> {
  const patch: DemoOrderOverride = {
    status: update.status,
    lastScan: update.lastScan,
  };
  if (update.eta !== undefined) patch.eta = update.eta;
  if (update.delayedBusinessDays !== undefined) {
    patch.delayedBusinessDays = update.delayedBusinessDays;
  }
  if (update.status === "delivered") {
    patch.daysSinceDelivery = 0;
    if (update.eta === undefined) patch.eta = null;
  }
  return patchDemoOrder(orderId, patch);
}
