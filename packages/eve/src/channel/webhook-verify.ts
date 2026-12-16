import { timingSafeEqual } from "node:crypto";

import { readBoundedBytes } from "#attachments/limited-read.js";
import { createLogger } from "#context/logging.js";

const log = createLogger("channel.webhook-verify");

export const DEFAULT_MAX_WEBHOOK_BYTES = 25 * 1024 * 1024;

export class WebhookBodyTooLargeError extends Error {
  readonly maxBytes: number;

  constructor(maxBytes: number) {
    super(`Webhook body exceeds maximum size of ${maxBytes} bytes.`);
    this.name = "WebhookBodyTooLargeError";
    this.maxBytes = maxBytes;
  }
}

export type WebhookVerifier = (request: Request, body: string) => unknown | Promise<unknown>;

export interface VerifiedWebhookBody {
  readonly body: string;
  readonly verified: boolean;
}

export interface ReadVerifiedWebhookBodyOptions {
  readonly maxBytes?: number;
}

export async function readBoundedWebhookBody(
  request: Request,
  maxBytes: number = DEFAULT_MAX_WEBHOOK_BYTES,
): Promise<string> {
  const bytes = await readBoundedBytes(
    request,
    maxBytes,
    (limit) => new WebhookBodyTooLargeError(limit),
  );
  return bytes.toString("utf8");
}

export async function readVerifiedWebhookBody(
  request: Request,
  webhookVerifier: WebhookVerifier | undefined,
  rejectedMessage: string,
  options?: ReadVerifiedWebhookBodyOptions,
): Promise<VerifiedWebhookBody> {
  const body = await readBoundedWebhookBody(request, options?.maxBytes);
  if (webhookVerifier === undefined) return { body, verified: false };
  const result = await webhookVerifier(request, body);
  if (!result) throw new Error(rejectedMessage);
  return { body: typeof result === "string" ? result : body, verified: true };
}

export function constantTimeCompare(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  try {
    return timingSafeEqual(Buffer.from(a), Buffer.from(b));
  } catch (error) {
    log.debug("timingSafeEqual threw", { error });
    return false;
  }
}
