import { describe, expect, it } from "vitest";

import type { Interaction } from "#channel/interaction-prompts.js";
import {
  decodeInputAction,
  renderInteractions,
  resolveCardActionAnswer,
} from "#channels/chat-sdk/input-actions.js";

const TELEGRAM_CALLBACK_DATA_LIMIT_BYTES = 64;

function encodeCallbackData(actionId: string, value: string | undefined): string {
  return `chat:${JSON.stringify(value === undefined ? { a: actionId } : { a: actionId, v: value })}`;
}

function buttons(node: unknown): Array<{ id: string; value?: string }> {
  if (typeof node !== "object" || node === null) return [];
  const record = node as { type?: string; id?: string; value?: string; children?: unknown[] };
  if (record.type === "button" && typeof record.id === "string")
    return [{ id: record.id, ...(record.value !== undefined && { value: record.value }) }];
  return (record.children ?? []).flatMap(buttons);
}

const approval: Interaction = {
  call: { callId: "call_1", input: {}, name: "needs_approval" },
  interactionId: "e216a297-6d46-43dc-9274-d84e9c0e8371",
  request: {
    kind: "approval",
    prompt: "Allow needs_approval?",
    options: [
      { id: "approve", label: "Approve" },
      { id: "deny", label: "Deny" },
    ],
  },
  status: "open",
  stepIndex: 0,
  turnId: "turn_0",
};

describe("renderInteractions", () => {
  it("fits every button of a UUID approval card in Telegram's 64-byte callback data", () => {
    const { card } = renderInteractions([approval], "eve_input:");

    const rendered = buttons(card);
    expect(rendered).toHaveLength(2);
    for (const button of rendered) {
      expect(
        Buffer.byteLength(encodeCallbackData(button.id, button.value), "utf8"),
      ).toBeLessThanOrEqual(TELEGRAM_CALLBACK_DATA_LIMIT_BYTES);
    }
  });

  it("resolves a pressed button to its request and option on the posted card", () => {
    const { card } = renderInteractions([approval], "eve_input:");
    const deny = buttons(card)[1];
    if (deny === undefined) throw new Error("Expected a Deny button.");

    const pressed = decodeInputAction(deny.id, "eve_input:", deny.value, "message-1");
    if (pressed === null) throw new Error("Expected the press to decode.");

    expect(resolveCardActionAnswer({ "message-1": { requests: [approval] } }, pressed)).toEqual({
      interactionId: approval.interactionId,
      optionId: "deny",
    });
    expect(
      resolveCardActionAnswer({}, pressed, {
        "message-1": [{ interactionId: approval.interactionId, optionIds: ["approve", "deny"] }],
      }),
    ).toEqual({
      interactionId: approval.interactionId,
      optionId: "deny",
    });
    expect(resolveCardActionAnswer({}, pressed)).toEqual(pressed);
  });

  it("still decodes buttons on cards posted with interaction ids", () => {
    expect(decodeInputAction("eve_input:request-1:approve", "eve_input:", "approve", "m")).toEqual({
      interactionId: "request-1",
      optionId: "approve",
    });
  });
});
