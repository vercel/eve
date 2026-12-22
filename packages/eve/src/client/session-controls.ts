import { parsePrewarmResponse, type PrewarmSessionResult } from "#protocol/prewarm-session.js";
import { createClientError } from "#client/client-error.js";
import type { ClientSessionContext } from "#client/session.js";
import { createClientUrl } from "#client/url.js";
import { parseDeliveryResponse, type DeliveryReceipt } from "#protocol/delivery.js";
import {
  createEveSessionCancelRoutePath,
  createEveSessionClearRoutePath,
  createEveSessionCompactRoutePath,
  createEveSessionEndRoutePath,
  createEveSessionRoutePath,
} from "#protocol/routes.js";

const paths = {
  cancel: createEveSessionCancelRoutePath,
  clear: createEveSessionClearRoutePath,
  compact: createEveSessionCompactRoutePath,
  end: createEveSessionEndRoutePath,
};

export async function prewarmClientSession(input: {
  readonly context: ClientSessionContext;
  readonly sessionId: string;
  readonly signal?: AbortSignal;
}): Promise<PrewarmSessionResult> {
  const fetchImpl: typeof fetch =
    input.context.fetch ?? ((url, init) => globalThis.fetch(url, init));
  const response = await fetchImpl(
    createClientUrl(input.context.baseUrl, createEveSessionRoutePath(input.sessionId)),
    {
      headers: await input.context.resolveHeaders(),
      method: "POST",
      signal: input.signal,
      credentials: input.context.credentials,
      redirect: input.context.redirect,
    },
  );
  const text = await response.text();
  if (!response.ok) throw createClientError(response.status, text, response.headers);
  let payload: unknown;
  try {
    payload = JSON.parse(text);
  } catch {
    throw new Error(`Prewarm route returned invalid JSON (${response.status}).`);
  }
  const result = parsePrewarmResponse(payload);
  if (result === undefined) throw new Error("Prewarm route returned an invalid response.");
  return { status: result.status };
}

export async function sendClientControl(input: {
  readonly context: ClientSessionContext;
  readonly kind: keyof typeof paths;
  readonly sessionId: string;
  readonly options?: {
    readonly signal?: AbortSignal;
    readonly turnId?: string | null;
    readonly reason?: string;
  };
}): Promise<DeliveryReceipt> {
  const { signal, turnId, reason } = input.options ?? {};
  const body = input.kind === "cancel" ? { turnId } : input.kind === "end" ? { reason } : {};
  const headers = await input.context.resolveHeaders();
  headers.set("content-type", "application/json");
  const fetchImpl: typeof fetch =
    input.context.fetch ?? ((url, init) => globalThis.fetch(url, init));
  const response = await fetchImpl(
    createClientUrl(input.context.baseUrl, paths[input.kind](input.sessionId)),
    {
      body: JSON.stringify(body),
      headers,
      method: "POST",
      signal,
      credentials: input.context.credentials,
      redirect: input.context.redirect,
    },
  );
  const text = await response.text();
  if (!response.ok) throw createClientError(response.status, text, response.headers);
  let payload: unknown;
  try {
    payload = JSON.parse(text);
  } catch {
    throw new Error(`${input.kind} route returned invalid JSON (${response.status}).`);
  }
  const result = parseDeliveryResponse(payload);
  if (result === undefined || result.sessionId !== input.sessionId)
    throw new Error(`${input.kind} route returned an invalid delivery receipt.`);
  return { sessionId: result.sessionId, deliveryId: result.deliveryId };
}
