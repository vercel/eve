# Slack canvas instructions

`@eve/slack-canvas` is a private workspace extension that adds guidance from a trusted Slack canvas to an eve agent. It uses canvas IDs, not titles, and does not change the built-in Slack channel.

## Mount the extension

1. Add `"@eve/slack-canvas": "workspace:*"` to the agent package’s dependencies.
2. Share the canvas in the mapped Slack channel and give the Slack bot access to the canvas and the `files:read` scope (plus `groups:read` on the built-in Slack channel’s app if you map private channels, so `app_mention` events can confirm private visibility through `conversations.info`). Reinstall the app if you add scopes.
3. Set `SUPPORT_SLACK_BOT_TOKEN` in the agent’s runtime environment to the bot token for the configured workspace.
4. Create `agent/extensions/slack-canvas.ts` with the workspace, channel, and canvas IDs:

```ts
import slackCanvas from "@eve/slack-canvas";

export default slackCanvas({
  workspaces: {
    T0123456789: {
      botTokenEnv: "SUPPORT_SLACK_BOT_TOKEN",
      channels: {
        C0123456789: "F0123456789",
      },
    },
  },
});
```

Omit `channelName` if the channel definition is `agent/channels/slack.ts`. Set it to the channel definition’s name if you use a different filename.

**Only map canvases whose editors you trust to write system instructions for this agent.** Do not put secrets in the canvas. The canvas text is sent to the model and does not replace tool permissions or approval gates.

Mapping a canvas is not a per-user Slack file ACL check: any participant in the mapped channel can trigger turns that load the canvas. To avoid copying private guidance into public conversations or public-channel traces, the extension only loads a canvas when Slack reports it is shared in that mapped channel:

- For public channels (or when channel visibility is unknown), the canvas must be publicly shared in that channel (`is_public` in `files.info`, with the channel in `channels` or `shares.public`). Private canvases are ignored on public channels.
- For private channels, a canvas privately shared in that channel loads only when Slack confirms the channel is private and eve classifies the session as `private`, where eve’s default trace policy omits prompt and response content in preview and production. Session visibility is fixed at session creation, so converting a public channel to private applies only to new sessions. If you configure a custom `tracePolicy` that records inputs on private channels, the canvas text is included in those traces.

## What to expect

New turns in a mapped Slack channel read the canvas, including new turns in existing threads. Canvas guidance stays fixed within a turn. The extension extracts text and includes up to 8,000 characters; it does not follow links or download embedded files.

Unmapped conversations and turns without Slack installation metadata get no canvas guidance. If Slack cannot return the canvas, the turn continues without it. Check the canvas ID, bot access, and token environment variable if guidance is missing. This prototype takes an explicit bot token per workspace; it does not reuse Vercel Connect grants automatically.
