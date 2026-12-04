import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { get as getBlob, put as putBlob } from "@vercel/blob";

import type { EscalationTicket } from "./helpdesk.js";
import type { Customer, Order, OrderStatus } from "./orders.js";

export interface DemoOrderOverride {
  status?: OrderStatus;
  lastScan?: string;
  eta?: string;
  delayedBusinessDays?: number;
  daysSinceDelivery?: number;
  cancellationReason?: string;
  returnId?: string;
  returnReason?: string;
  returnItems?: string[];
}

export interface DemoStoreSnapshot {
  version: 1;
  orderOverrides: Record<string, DemoOrderOverride>;
  orderSessions: Record<string, string>;
  tickets: Record<string, EscalationTicket>;
}

const BLOB_PATHNAME = "fieldmade/support-store.json";

function useBlobStorage(): boolean {
  return Boolean(process.env.BLOB_READ_WRITE_TOKEN) && !process.env.SUPPORT_STORE_PATH;
}

function getLocalStorePath(): string {
  if (process.env.SUPPORT_STORE_PATH) return process.env.SUPPORT_STORE_PATH;
  const stateDir = process.env.EVE_DEV_STATE_DIR ?? join(process.cwd(), ".eve");
  return join(stateDir, "support-store.json");
}

function emptySnapshot(): DemoStoreSnapshot {
  return {
    version: 1,
    orderOverrides: {},
    orderSessions: {},
    tickets: {},
  };
}

let memoryFallback: DemoStoreSnapshot = emptySnapshot();

function normalizeSnapshot(raw: unknown): DemoStoreSnapshot {
  if (!raw || typeof raw !== "object") return emptySnapshot();
  const obj = raw as Partial<DemoStoreSnapshot>;
  return {
    version: 1,
    orderOverrides:
      typeof obj.orderOverrides === "object" && obj.orderOverrides !== null
        ? obj.orderOverrides
        : {},
    orderSessions:
      typeof obj.orderSessions === "object" && obj.orderSessions !== null ? obj.orderSessions : {},
    tickets: typeof obj.tickets === "object" && obj.tickets !== null ? obj.tickets : {},
  };
}

export function getDemoStorageMode(): "vercel-blob" | "local-json" {
  return useBlobStorage() ? "vercel-blob" : "local-json";
}

export async function loadDemoStore(): Promise<DemoStoreSnapshot> {
  if (useBlobStorage()) {
    try {
      const result = await getBlob(BLOB_PATHNAME, { access: "private", useCache: false });
      if (result?.statusCode === 200) {
        const text = await new Response(result.stream).text();
        return normalizeSnapshot(JSON.parse(text));
      }
      return emptySnapshot();
    } catch {
      return emptySnapshot();
    }
  }

  try {
    const text = await readFile(getLocalStorePath(), "utf8");
    const parsed = normalizeSnapshot(JSON.parse(text));
    memoryFallback = parsed;
    return parsed;
  } catch {
    return structuredClone(memoryFallback);
  }
}

export async function saveDemoStore(snapshot: DemoStoreSnapshot): Promise<void> {
  const payload = JSON.stringify(snapshot, null, 2);
  if (useBlobStorage()) {
    await putBlob(BLOB_PATHNAME, payload, {
      access: "private",
      addRandomSuffix: false,
      allowOverwrite: true,
      contentType: "application/json",
    });
    return;
  }

  memoryFallback = structuredClone(snapshot);
  try {
    const storePath = getLocalStorePath();
    await mkdir(dirname(storePath), { recursive: true });
    await writeFile(storePath, payload, "utf8");
  } catch {
    // Keep memoryFallback when running on a read-only filesystem without Blob configured.
  }
}

export async function resetDemoStore(): Promise<void> {
  await saveDemoStore(emptySnapshot());
}

export const DEMO_CUSTOMERS: readonly Customer[] = [
  {
    id: "cust_maya",
    name: "Maya Lin",
    email: "maya@example.com",
    phone: "+15550101234",
    address: "412 Cedar St, Minneapolis, MN 55414",
  },
  {
    id: "cust_devon",
    name: "Devon Brooks",
    email: "devon@example.com",
    phone: "+15550109876",
    address: "88 Pine Ave, Apt 4B, Portland, OR 97205",
  },
];

export const DEMO_ORDERS: readonly Order[] = [
  {
    id: "FM-1042",
    customerId: "cust_maya",
    status: "in_transit",
    items: [
      {
        sku: "BAG-WKND-TAN",
        name: "Trail Canvas Weekender",
        quantity: 1,
        priceCents: 18500,
      },
    ],
    totalCents: 18500,
    carrier: "UPS",
    trackingNumber: "1Z999AA10123456784",
    lastScan: "Weather hold at regional hub (Chicago, IL)",
    eta: "2 business days",
    delayedBusinessDays: 4,
  },
  {
    id: "FM-1038",
    customerId: "cust_maya",
    status: "delivered",
    items: [
      {
        sku: "JKT-WAX-OLV-M",
        name: "Waxed Field Jacket (Olive, M)",
        quantity: 1,
        priceCents: 24000,
      },
    ],
    totalCents: 24000,
    carrier: "UPS",
    trackingNumber: "1Z999AA10123456110",
    lastScan: "Delivered — front porch",
    daysSinceDelivery: 6,
  },
  {
    id: "FM-1055",
    customerId: "cust_maya",
    status: "processing",
    items: [
      {
        sku: "MUG-ENML-SET",
        name: "Enamel Camp Mug Set (2-Pack)",
        quantity: 1,
        priceCents: 4800,
      },
    ],
    totalCents: 4800,
    lastScan: "Order received — preparing for warehouse pick",
    eta: "Ships within 1 business day",
  },
  {
    id: "FM-1019",
    customerId: "cust_devon",
    status: "delivered",
    items: [
      {
        sku: "TOP-MRNO-SLT-L",
        name: "Merino Base Layer (Slate, L)",
        quantity: 1,
        priceCents: 11000,
      },
    ],
    totalCents: 11000,
    carrier: "FedEx",
    trackingNumber: "748999820193",
    lastScan: "Delivered — mailroom",
    daysSinceDelivery: 47,
  },
  {
    id: "FM-1049",
    customerId: "cust_devon",
    status: "delivered",
    items: [
      {
        sku: "ARC-SMPL-FS",
        name: "Archive Sample Pack (Final Sale)",
        quantity: 1,
        priceCents: 6500,
        finalSale: true,
      },
    ],
    totalCents: 6500,
    carrier: "FedEx",
    trackingNumber: "748999820410",
    lastScan: "Delivered — front door",
    daysSinceDelivery: 4,
  },
];
