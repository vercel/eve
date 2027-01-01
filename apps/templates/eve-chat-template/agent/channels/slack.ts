import { connectSlackCredentials } from "@vercel/connect/eve";
import { slackChannel } from "eve/channels/slack";

// SLACK_CONNECTOR is the UID returned by Vercel Connect (optional in the
// "Deploy with Vercel" flow). For local setup, create a connector with:
// `vercel connect create slack --name eve-chat-template --triggers`.
const slackConnector = process.env.SLACK_CONNECTOR?.trim() || "slack/eve-chat-template";

export default slackChannel({
  credentials: connectSlackCredentials(slackConnector),
  uploadPolicy: "disabled",
});
