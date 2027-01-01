import { connectSlackCredentials } from "@vercel/connect/eve";
import { slackChannel } from "eve/channels/slack";
import { SLACK_CONNECTOR } from "../lib/config.ts";

// Where people set, check on, and steer goals: DM the agent or mention it.
// Updates from a goal's thread come back to the Slack thread that started it.
// Before a wide rollout, add membership checks to `onAppMention` and
// `onDirectMessage`, since goals can open pull requests.
export default slackChannel({
  credentials: connectSlackCredentials(SLACK_CONNECTOR),
});
