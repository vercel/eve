import { defineState } from "eve/context";

import {
  findCustomerByEmail,
  findCustomerByPhone,
  getOrder,
  normalizeOrderId,
  type Customer,
  type Order,
} from "./orders.js";

export interface SupportSessionState {
  customerId: string | null;
  activeOrderId: string | null;
  verifiedOrderIds: string[];
}

export interface CallerIdentity {
  email?: string;
  phone?: string;
  principalId?: string;
  issuer?: string;
}

export const supportSession = defineState<SupportSessionState>("support.session", () => ({
  customerId: null,
  activeOrderId: null,
  verifiedOrderIds: [],
}));

interface AuthLike {
  readonly attributes?: Readonly<Record<string, unknown>>;
  readonly subject?: string;
  readonly principalId?: string;
  readonly issuer?: string;
}

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const PHONE_PATTERN = /^\+?\d[\d\s().-]{6,}$/;

function firstString(...values: unknown[]): string | undefined {
  for (const value of values) {
    if (typeof value === "string" && value.trim().length > 0) {
      return value.trim();
    }
  }
  return undefined;
}

export function extractCallerIdentity(auth: AuthLike | null | undefined): CallerIdentity {
  if (!auth) return {};
  const attributes = auth.attributes;
  const subject = firstString(auth.subject);
  const from = firstString(attributes?.from);

  let email = firstString(attributes?.email);
  let phone = firstString(attributes?.phoneNumber, attributes?.phone);

  for (const candidate of [from, subject]) {
    if (!candidate) continue;
    if (!email && EMAIL_PATTERN.test(candidate)) {
      email = candidate;
    } else if (!phone && PHONE_PATTERN.test(candidate)) {
      phone = candidate;
    }
  }

  const caller: CallerIdentity = {};
  if (email) caller.email = email;
  if (phone) caller.phone = phone;
  if (typeof auth.principalId === "string" && auth.principalId.length > 0) {
    caller.principalId = auth.principalId;
  }
  if (typeof auth.issuer === "string" && auth.issuer.length > 0) {
    caller.issuer = auth.issuer;
  }
  return caller;
}

export async function resolveChannelCustomer(
  auth: AuthLike | null | undefined,
): Promise<Customer | undefined> {
  const caller = extractCallerIdentity(auth);

  if (caller.email) {
    const match = await findCustomerByEmail(caller.email);
    if (match) return match;
  }

  if (caller.phone) {
    const match = await findCustomerByPhone(caller.phone);
    if (match) return match;
  }

  return undefined;
}

export async function getVerifiedCustomerId(auth?: AuthLike | null): Promise<string | null> {
  const state = supportSession.get();
  if (state.customerId) return state.customerId;
  return (await resolveChannelCustomer(auth))?.id ?? null;
}

export async function loadActiveVerifiedOrder(): Promise<Order | undefined> {
  const state = supportSession.get();
  if (!state.customerId || !state.activeOrderId) return undefined;
  const order = await getOrder(state.activeOrderId);
  if (!order || order.customerId !== state.customerId) return undefined;
  return order;
}

export async function hasVerifiedOrderAccess(orderId: string): Promise<boolean> {
  const normalized = normalizeOrderId(orderId);
  const state = supportSession.get();
  if (state.verifiedOrderIds.includes(normalized)) return true;
  if (!state.customerId) return false;
  const order = await getOrder(normalized);
  return order?.customerId === state.customerId;
}

export function bindVerifiedOrder(customerId: string, orderId: string): void {
  const normalized = normalizeOrderId(orderId);
  supportSession.update((current) => ({
    ...current,
    customerId,
    activeOrderId: normalized,
    verifiedOrderIds: current.verifiedOrderIds.includes(normalized)
      ? current.verifiedOrderIds
      : [...current.verifiedOrderIds, normalized],
  }));
}
