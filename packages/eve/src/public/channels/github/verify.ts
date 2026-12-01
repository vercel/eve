import {
  resolveGitHubWebhookSecret,
  type GitHubWebhookSecret,
} from "#public/channels/github/auth.js";
import {
  constantTimeCompare,
  hmacHex,
  verifyWebhookRequest,
  type WebhookVerifier,
} from "#public/channels/shared/verify.js";

/** Caller-supplied inbound webhook verifier used as an alternative to HMAC verification. */
export type GitHubWebhookVerifier = WebhookVerifier;

export function verifyGitHubRequest(
  request: Request,
  options: {
    readonly webhookSecret?: GitHubWebhookSecret;
    readonly webhookVerifier?: GitHubWebhookVerifier;
  },
): Promise<string> {
  return verifyWebhookRequest(request, {
    channelName: "githubChannel",
    webhookVerifier: options.webhookVerifier,
    async verifyNative(req, body) {
      const secret = await resolveGitHubWebhookSecret(options.webhookSecret);
      const signature = req.headers.get("x-hub-signature-256") ?? "";
      if (!signature) {
        throw new Error("githubChannel: inbound request missing X-Hub-Signature-256.");
      }
      if (!constantTimeCompare(signGitHubWebhookBody(body, secret), signature)) {
        throw new Error("githubChannel: inbound request signature mismatch.");
      }
    },
  });
}

export function signGitHubWebhookBody(body: string, secret: string): string {
  return `sha256=${hmacHex(secret, body)}`;
}
