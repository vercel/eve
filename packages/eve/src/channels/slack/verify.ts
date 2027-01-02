import { verifySlackRequest as verifySlackWebhookRequest } from "@chat-adapter/slack/webhook";
import { readVerifiedWebhookBody } from "#channel/webhook-verify.js";

/** Caller-supplied inbound Slack webhook verifier. */
export type SlackWebhookVerifier = (request: Request, body: string) => Promise<unknown> | unknown;

const MAX_SLACK_WEBHOOK_BYTES = 1024 * 1024;

interface SlackVerifyOptions {
  readonly signingSecret: string | undefined;
  readonly webhookVerifier: SlackWebhookVerifier | undefined;
  readonly maxSkewSeconds?: number;
}

export async function verifySlackRequest(
  request: Request,
  options: SlackVerifyOptions,
): Promise<string> {
  if (
    options.webhookVerifier === undefined &&
    (!options.signingSecret || options.signingSecret.trim().length === 0)
  ) {
    throw new Error(
      "slackChannel: missing signing secret. Pass credentials.signingSecret, " +
        "set SLACK_SIGNING_SECRET, or supply credentials.webhookVerifier.",
    );
  }

  const { body, verified } = await readVerifiedWebhookBody(
    request,
    options.webhookVerifier,
    "slackChannel: inbound webhook verifier rejected the request.",
    { maxBytes: MAX_SLACK_WEBHOOK_BYTES },
  );
  if (verified) return body;

  const boundedRequest = new Request(request.url, {
    body: request.method === "GET" || request.method === "HEAD" ? undefined : body,
    headers: request.headers,
    method: request.method,
  });

  try {
    return await verifySlackWebhookRequest(boundedRequest, options);
  } catch (error) {
    throw normalizeSlackWebhookError(error);
  }
}

function normalizeSlackWebhookError(error: unknown): Error {
  const message = error instanceof Error ? error.message : String(error);
  if (message.includes("verifier rejected")) {
    return new Error("slackChannel: inbound webhook verifier rejected the request.");
  }
  if (message.includes("signature headers")) {
    return new Error("slackChannel: inbound request missing Slack signature headers.");
  }
  if (message.includes("timestamp is invalid")) {
    return new Error("slackChannel: inbound request has malformed timestamp.");
  }
  if (message.includes("timestamp is too old")) {
    return new Error("slackChannel: inbound request timestamp outside allowed skew.");
  }
  if (message.includes("signature is invalid")) {
    return new Error("slackChannel: inbound request signature mismatch.");
  }
  return error instanceof Error ? error : new Error(message);
}
