---
"eve": patch
---

Fix channel routing, HITL safety, attachment parsing, MCP skill serving, and Slack background work handling.

- Preserve named-agent mount paths (`publicRoutePath`) in Twilio voice Gather action URLs.
- Omit the Approve button in Telegram approval cards when the prompt is truncated past `TELEGRAM_PROMPT_MAX_LENGTH`.
- Map extension skills (`<extension>__<skill>`) to valid MCP served names (`<extension>-<skill>`) while reading files from `sourceName`.
- Use `createBackgroundWork` for Slack `onEvent` `waitUntil` tasks so rejections are logged and nested tasks are drained.
- Fall back to parsing strict Slack user IDs from `principalId` so refused clicks on relayed approval cards notify the clicker.
- Convert markdown bold (`**text**`) to Slack mrkdwn on HITL prompts while preserving Slack text escaping.
- Support Office MIME types, normalize `image/*` / `application/octet-stream`, and defer upload policy enforcement to staging in Teams attachments.
- Parse inbound Telegram `video` and `video_note` attachments.
