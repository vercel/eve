import { describe, expect, it } from "vitest";

import { parseRecallEvent, signRecallWebhook, verifyRecallWebhook } from "./webhook.js";

const bot = { id: "bot_1", metadata: { requestedBy: "alice", ignored: 3 } };
const participant = {
  email: null,
  extra_data: {},
  id: 12,
  is_host: true,
  name: " Alice ",
  platform: "desktop",
};

describe("parseRecallEvent", () => {
  it("joins transcript words and tidies the spaces before punctuation", () => {
    const event = parseRecallEvent({
      data: {
        bot,
        data: {
          participant,
          words: [
            { text: "Eve" },
            { text: "," },
            { text: "open" },
            { text: "a" },
            { text: "ticket" },
            { text: "." },
          ],
        },
      },
      event: "transcript.data",
    });

    expect(event).toEqual({
      botId: "bot_1",
      botMetadata: { requestedBy: "alice" },
      participant: { id: "12", isHost: true, name: "Alice" },
      text: "Eve, open a ticket.",
      type: "speech",
    });
  });

  it("reads a chat message and who it was sent to", () => {
    const event = parseRecallEvent({
      data: { bot, data: { data: { text: "hi eve", to: "only_bot" }, participant } },
      event: "participant_events.chat_message",
    });

    expect(event).toMatchObject({ text: "hi eve", to: "only_bot", type: "chat" });
  });

  it("reads a bot status webhook without a participant", () => {
    const event = parseRecallEvent({
      data: { bot, data: { code: "call_ended", sub_code: "call_ended_by_host" } },
      event: "bot.call_ended",
    });

    expect(event).toMatchObject({
      status: "call_ended",
      subCode: "call_ended_by_host",
      type: "status",
    });
  });

  it.each([
    [
      "an event the channel doesn't handle",
      { data: { bot, data: { participant } }, event: "participant_events.webcam_on" },
    ],
    [
      "an empty utterance",
      { data: { bot, data: { participant, words: [] } }, event: "transcript.data" },
    ],
    [
      "a payload without a bot",
      { data: { data: { participant } }, event: "participant_events.join" },
    ],
    [
      "a participant without an id",
      { data: { bot, data: { participant: { name: "x" } } }, event: "participant_events.join" },
    ],
  ])("ignores %s", (_name, payload) => {
    expect(parseRecallEvent(payload)).toBeNull();
  });
});

const SECRET = `whsec_${Buffer.from("recall-test-secret").toString("base64")}`;
const NOW = 1_800_000_000_000;
const PAYLOAD = '{"event":"transcript.data"}';

function headers(input: {
  readonly prefix?: "webhook" | "svix";
  readonly secret?: string;
  readonly timestamp?: number;
  readonly signature?: string;
}): Headers {
  const prefix = input.prefix ?? "webhook";
  const timestamp = input.timestamp ?? NOW / 1000;
  const signature =
    input.signature ??
    `v1,${signRecallWebhook({ id: "msg_1", payload: PAYLOAD, secret: input.secret ?? SECRET, timestamp })}`;
  return new Headers({
    [`${prefix}-id`]: "msg_1",
    [`${prefix}-signature`]: signature,
    [`${prefix}-timestamp`]: String(timestamp),
  });
}

describe("verifyRecallWebhook", () => {
  it.each([
    ["a workspace-signed delivery", headers({}), true],
    ["a legacy Svix-signed delivery", headers({ prefix: "svix" }), true],
    ["another secret's signature", headers({ secret: `whsec_${btoa("other")}` }), false],
    ["a delivery older than five minutes", headers({ timestamp: NOW / 1000 - 301 }), false],
    ["a non-v1 signature", headers({ signature: "v2,abc" }), false],
  ])("for %s returns %s", (_name, signed, expected) => {
    expect(
      verifyRecallWebhook({ headers: signed, now: NOW, payload: PAYLOAD, secret: SECRET }),
    ).toBe(expected);
  });

  it("accepts any listed signature, so a rotated secret keeps verifying", () => {
    const valid = headers({}).get("webhook-signature")!;
    const rotated = headers({ signature: `v1,${btoa("stale")} ${valid}` });

    expect(
      verifyRecallWebhook({ headers: rotated, now: NOW, payload: PAYLOAD, secret: SECRET }),
    ).toBe(true);
  });

  it("rejects a body that differs from the signed one", () => {
    expect(
      verifyRecallWebhook({
        headers: headers({}),
        now: NOW,
        payload: `${PAYLOAD} `,
        secret: SECRET,
      }),
    ).toBe(false);
  });
});
