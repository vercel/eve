import { timingSafeEqual } from "node:crypto";

import { createLogger } from "#context/logging.js";

const log = createLogger("channel.webhook-verify");

export type WebhookVerifier = (request: Request, body: string) => unknown | Promise<unknown>;

export interface VerifiedWebhookBody {
  readonly body: string;
  readonly verified: boolean;
}

export async function readVerifiedWebhookBody(
  request: Request,
  webhookVerifier: WebhookVerifier | undefined,
  rejectedMessage: string,
): Promise<VerifiedWebhookBody> {
  const body = await request.text();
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
