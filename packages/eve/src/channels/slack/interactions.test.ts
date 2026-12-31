import { describe, expect, it } from "vitest";

import { parseSlackWebhookBody } from "@chat-adapter/slack/webhook";
import { parseBlockActionsPayload, parseShortcutPayload } from "#channels/slack/interactions.js";

function makePayload(overrides: Record<string, unknown>): Record<string, unknown> {
  return {
    actions: [{ action_id: "test_action", value: "test_value" }],
    channel: { id: "C0123456789" },
    message: { ts: "1700000000.000000", thread_ts: "1700000000.000000", blocks: [] },
    team: { id: "T0123456789" },
    user: {
      id: "U0123456789",
      username: "jane.doe",
      name: "jane.doe",
      team_id: "T0123456789",
    },
    ...overrides,
  };
}

describe("parseShortcutPayload", () => {
  it("normalizes a message shortcut", () => {
    expect(
      parseShortcutPayload({
        type: "message_action",
        callback_id: "summarize_message",
        trigger_id: "trigger-123",
        team: { id: "T_INSTALLATION" },
        user: { id: "U01", username: "ada", team_id: "T_ACTOR" },
        channel: { id: "C01" },
        message: {
          text: "Please summarize this",
          ts: "1700000000.000200",
          thread_ts: "1700000000.000100",
          user: "U02",
        },
        response_url: "https://hooks.slack.com/actions/example",
      }),
    ).toEqual({
      type: "message_action",
      callbackId: "summarize_message",
      triggerId: "trigger-123",
      teamId: "T_ACTOR",
      user: { id: "U01", username: "ada", name: undefined },
      channelId: "C01",
      message: {
        text: "Please summarize this",
        ts: "1700000000.000200",
        threadTs: "1700000000.000100",
        userId: "U02",
      },
      responseUrl: "https://hooks.slack.com/actions/example",
    });
  });

  it("normalizes a global shortcut without message fields", () => {
    expect(
      parseShortcutPayload({
        type: "shortcut",
        callback_id: "new_request",
        trigger_id: "trigger-456",
        team: { id: "T01" },
        user: { id: "U01", name: "ada" },
      }),
    ).toEqual({
      type: "shortcut",
      callbackId: "new_request",
      triggerId: "trigger-456",
      teamId: "T01",
      user: { id: "U01", username: undefined, name: "ada" },
    });
  });

  it("rejects malformed and unrelated interaction payloads", () => {
    expect(parseShortcutPayload({ type: "block_actions" })).toBeNull();
    expect(parseShortcutPayload({ type: "shortcut", callback_id: "missing-fields" })).toBeNull();
  });
});

describe("parseBlockActionsPayload", () => {
  it("resolves a click on an ephemeral thread reply to its thread and exposes the response URL", () => {
    const { message: _message, ...withoutMessage } = makePayload({
      type: "block_actions",
      actions: [{ action_id: "resume", value: "U0123456789" }],
    });
    const body = new URLSearchParams({
      payload: JSON.stringify({
        ...withoutMessage,
        container: {
          type: "message",
          message_ts: "1700000000.000300",
          channel_id: "C0123456789",
          is_ephemeral: true,
          thread_ts: "1700000000.000100",
        },
        response_url: "https://hooks.slack.com/actions/T01/1/abc",
      }),
    }).toString();
    const payload = parseSlackWebhookBody(body, {
      contentType: "application/x-www-form-urlencoded",
    });
    if (payload.kind !== "block_actions") throw new Error("expected block_actions");

    const parsed = parseBlockActionsPayload(payload);

    expect(parsed).toMatchObject({ channelId: "C0123456789", threadTs: "1700000000.000100" });
    expect(parsed?.actions[0]).toMatchObject({
      actionId: "resume",
      messageTs: "1700000000.000300",
      responseUrl: "https://hooks.slack.com/actions/T01/1/abc",
    });
  });

  it("parses raw container-only ephemeral block_actions payloads without a message object", () => {
    const {
      message: _message,
      channel: _channel,
      ...withoutMessage
    } = makePayload({
      type: "block_actions",
      actions: [{ action_id: "resume", value: "U0123456789" }],
    });

    const parsed = parseBlockActionsPayload({
      ...withoutMessage,
      container: {
        type: "message",
        message_ts: "1700000000.000300",
        channel_id: "C0123456789",
        is_ephemeral: true,
        thread_ts: "1700000000.000100",
      },
      response_url: "https://hooks.slack.com/actions/T01/1/abc",
    });

    expect(parsed).toMatchObject({
      channelId: "C0123456789",
      ephemeral: true,
      threadTs: "1700000000.000100",
    });
    expect(parsed?.actions[0]).toMatchObject({
      actionId: "resume",
      messageTs: "1700000000.000300",
      responseUrl: "https://hooks.slack.com/actions/T01/1/abc",
    });
  });

  it("exposes the actor as a nested user object on each parsed action", () => {
    const parsed = parseBlockActionsPayload(
      makePayload({
        actions: [
          { action_id: "approve", value: "v1" },
          { action_id: "dismiss", value: "v2" },
        ],
      }),
    );
    expect(parsed?.actions).toHaveLength(2);
    for (const action of parsed?.actions ?? []) {
      expect(action.user).toEqual({
        id: "U0123456789",
        username: "jane.doe",
        name: "jane.doe",
      });
    }
  });

  it("separates the installation and actor workspaces in block_actions", () => {
    const body = new URLSearchParams({
      payload: JSON.stringify(
        makePayload({
          type: "block_actions",
          team: { id: "T_INSTALLATION" },
          user: {
            id: "U0123456789",
            username: "jane.doe",
            name: "jane.doe",
            team_id: "T_ACTOR",
          },
          actions: [
            {
              action_id: "priority",
              type: "static_select",
              selected_option: {
                value: "high",
                text: { type: "plain_text", text: "High" },
              },
            },
          ],
          message: {
            ts: "1700000000.000200",
            thread_ts: "1700000000.000100",
            blocks: [{ type: "section", text: { type: "mrkdwn", text: "Pick one" } }],
          },
        }),
      ),
    }).toString();
    const payload = parseSlackWebhookBody(body, {
      contentType: "application/x-www-form-urlencoded",
    });
    expect(payload.kind).toBe("block_actions");
    if (payload.kind !== "block_actions") throw new Error("expected block_actions");

    const parsed = parseBlockActionsPayload(payload);

    expect(parsed).toMatchObject({
      channelId: "C0123456789",
      installationTeamId: "T_INSTALLATION",
      threadTs: "1700000000.000100",
      teamId: "T_ACTOR",
    });
    expect(parsed?.messageBlocks).toHaveLength(1);
    expect(parsed?.actions[0]).toMatchObject({
      actionId: "priority",
      label: "High",
      messageTs: "1700000000.000200",
      selectedOptionValue: "high",
      user: {
        id: "U0123456789",
        username: "jane.doe",
        name: "jane.doe",
      },
    });
  });
});
