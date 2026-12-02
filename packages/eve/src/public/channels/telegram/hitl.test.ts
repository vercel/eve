import { describe, expect, it } from "vitest";

import {
  TELEGRAM_CALLBACK_RESPONSE_PREFIX,
  TELEGRAM_REPLY_RESPONSE_PREFIX,
  isTelegramSyntheticResponse,
  registerTelegramFreeformPrompt,
  renderTelegramInteraction,
  resolveTelegramAnswers,
  telegramReplyAnswer,
  type TelegramHitlState,
} from "#public/channels/telegram/hitl.js";

describe("renderTelegramInteraction", () => {
  it("renders option requests as compact inline-keyboard callbacks", () => {
    const state: TelegramHitlState = {};
    const rendered = renderTelegramInteraction(
      {
        call: { callId: "call_1", input: {}, name: "ask_question" },
        request: {
          kind: "question",
          options: [
            { id: "approve", label: "Approve" },
            { id: "cancel", label: "Cancel" },
          ],
          prompt: "Approve?",
        },
        status: "open",
        turnId: "turn_0",
        stepIndex: 0,
        interactionId: "very-long-request-id-that-would-not-fit-comfortably-in-callback-data",
      },
      state,
    );

    expect(rendered.replyMarkup).toEqual({
      inline_keyboard: [
        [
          { callback_data: "eve:0", text: "Approve" },
          { callback_data: "eve:1", text: "Cancel" },
        ],
      ],
    });
    expect(Object.keys(state.hitlCallbacks ?? {})).toEqual(["eve:0", "eve:1"]);
    expect("eve:0".length).toBeLessThanOrEqual(64);
    expect(rendered.text).toBe("Approve?");
  });

  it("includes full option descriptions in the message text and keeps bounded buttons", () => {
    const state: TelegramHitlState = {};
    const warning = `${"A".repeat(90)} IMPORTANT: selecting this option loses data.`;
    const rendered = renderTelegramInteraction(
      {
        call: { callId: "call_1", input: {}, name: "ask_question" },
        request: {
          allowFreeform: true,
          display: "select",
          kind: "question",
          options: [
            { description: warning, id: "one", label: "Option one" },
            { description: "No data is lost.", id: "two", label: "Option two" },
          ],
          prompt: "Choose an option",
        },
        status: "open",
        turnId: "turn_0",
        stepIndex: 0,
        interactionId: "req_1",
      },
      state,
    );

    expect(rendered.text).toContain("Choose an option");
    expect(rendered.text).toContain(warning);
    expect(rendered.text).toContain("No data is lost.");
    expect(rendered.text.length).toBeLessThanOrEqual(4000);
    expect(rendered.replyMarkup).toEqual({
      inline_keyboard: [
        [
          { callback_data: "eve:0", text: "Option one" },
          { callback_data: "eve:1", text: "Option two" },
        ],
      ],
    });
    expect(
      resolveTelegramAnswers(state, [
        { interactionId: `${TELEGRAM_CALLBACK_RESPONSE_PREFIX}eve:0`, optionId: "selected" },
      ]),
    ).toEqual([{ interactionId: "req_1", optionId: "one" }]);
  });

  it("keeps option descriptions visible within Telegram's limit even with a long prompt", () => {
    const warning = "IMPORTANT: selecting this option loses data.";
    const rendered = renderTelegramInteraction(
      {
        call: { callId: "call_1", input: {}, name: "ask_question" },
        request: {
          display: "select",
          kind: "question",
          options: [
            { description: warning, id: "one", label: "Option one" },
            { description: "No data is lost.", id: "two", label: "Option two" },
          ],
          prompt: "P".repeat(4500),
        },
        status: "open",
        turnId: "turn_0",
        stepIndex: 0,
        interactionId: "req_long",
      },
      {},
    );

    expect(rendered.text.length).toBeLessThanOrEqual(4000);
    expect(rendered.text).toContain(warning);
    expect(rendered.text).toContain("No data is lost.");
  });

  it("renders freeform requests as ForceReply prompts", () => {
    const rendered = renderTelegramInteraction(
      {
        call: { callId: "call_1", input: {}, name: "ask_question" },
        request: { allowFreeform: true, kind: "question", prompt: "Explain" },
        status: "open",
        turnId: "turn_0",
        stepIndex: 0,
        interactionId: "call_1",
      },
      {},
    );

    expect(rendered).toMatchObject({
      freeformRequestId: "call_1",
      replyMarkup: { force_reply: true, selective: true },
      text: "Explain",
    });
  });
});

describe("resolveTelegramAnswers", () => {
  it("maps replies to ForceReply prompts back to freeform answers", () => {
    const state: TelegramHitlState = {};
    registerTelegramFreeformPrompt(state, { messageId: "99", requestId: "call_1" });

    expect(
      resolveTelegramAnswers(state, [telegramReplyAnswer({ messageId: "99", text: "approved" })]),
    ).toEqual([{ interactionId: "call_1", text: "approved" }]);
    expect(state.pendingFreeformReplies).toEqual({});
  });

  it("skips stale synthetic responses and preserves normal responses", () => {
    const staleCallback = {
      optionId: "selected",
      interactionId: `${TELEGRAM_CALLBACK_RESPONSE_PREFIX}eve:old`,
    };
    const staleReply = {
      interactionId: `${TELEGRAM_REPLY_RESPONSE_PREFIX}99`,
      text: "ignored",
    };
    const normal = { interactionId: "direct", optionId: "ok" };

    expect(resolveTelegramAnswers({}, [staleCallback, staleReply, normal])).toEqual([normal]);
    expect(isTelegramSyntheticResponse(staleCallback)).toBe(true);
    expect(isTelegramSyntheticResponse(normal)).toBe(false);
  });
});
