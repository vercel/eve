import { createHmac } from "node:crypto";

export function slackSignatureHeaders(
  signingSecret: string,
  body: string,
  contentType: string,
): Record<string, string> {
  const timestamp = String(Math.floor(Date.now() / 1000));
  const digest = createHmac("sha256", signingSecret)
    .update(`v0:${timestamp}:${body}`)
    .digest("hex");
  return {
    "content-type": contentType,
    "x-slack-request-timestamp": timestamp,
    "x-slack-signature": `v0=${digest}`,
  };
}

export function slackEventCallback(input: {
  readonly botUserId: string;
  readonly event: Record<string, unknown>;
  readonly eventId: string;
  readonly teamId: string;
}): Record<string, unknown> {
  return {
    authorizations: [
      {
        is_bot: true,
        is_enterprise_install: false,
        team_id: input.teamId,
        user_id: input.botUserId,
      },
    ],
    event: input.event,
    event_id: input.eventId,
    event_time: Math.floor(Date.now() / 1000),
    team_id: input.teamId,
    type: "event_callback",
  };
}
