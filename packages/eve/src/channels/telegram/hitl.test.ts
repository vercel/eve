import { describe, expect, it } from "vitest";

import {
  TELEGRAM_CALLBACK_RESPONSE_PREFIX,
  TELEGRAM_REPLY_RESPONSE_PREFIX,
  isTelegramSyntheticResponse,
  registerTelegramFreeformPrompt,
  registerTelegramHitlPrompt,
  renderTelegramInteraction,
  resolveTelegramAnswers,
  takeTelegramResolvedPrompt,
  telegramCallbackAnswer,
  telegramReplyAnswer,
  type TelegramHitlState,
} from "#channels/telegram/hitl.js";

describe("renderTelegramInteraction", () => {
  it("renders option requests as compact inline-keyboard callbacks", () => {
    const state: TelegramHitlState = {};
    const request = {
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
    } as const;
    const rendered = renderTelegramInteraction(request, state);
    registerTelegramHitlPrompt(state, request, { messageId: "100", text: rendered.text });

    expect(rendered.replyMarkup).toEqual({
      inline_keyboard: [
        [
          { callback_data: "eve:0", text: "Approve" },
          { callback_data: "eve:1", text: "Cancel" },
        ],
      ],
    });
    expect(resolveTelegramAnswers(state, [telegramCallbackAnswer("eve:0", "100")])).toEqual([
      { interactionId: request.interactionId, optionId: "approve" },
    ]);
    expect(resolveTelegramAnswers(state, [telegramCallbackAnswer("eve:0", "99")])).toEqual([]);
  });

  it("omits the approve button with a truncation warning when an approval prompt exceeds TELEGRAM_PROMPT_MAX_LENGTH", () => {
    const state: TelegramHitlState = {};
    const request = {
      call: { callId: "call_big", input: {}, name: "send_email" },
      request: {
        kind: "approval",
        options: [
          { id: "approve", label: "Approve" },
          { id: "deny", label: "Deny" },
        ],
        prompt: "x".repeat(4500),
      },
      status: "open",
      turnId: "turn_0",
      stepIndex: 0,
      interactionId: "approval_big",
    } as const;
    const rendered = renderTelegramInteraction(request, state);
    const keyboard = (rendered.replyMarkup as { inline_keyboard: Array<Array<{ text: string }>> })
      .inline_keyboard;
    expect(rendered.text.length).toBeLessThanOrEqual(4000);
    expect(rendered.text).toContain("truncated to fit Telegram's 4,000-character limit");
    expect(keyboard.flat().map((b) => b.text)).toEqual(["Deny"]);
  });

  it("shows an approval's tool input under the prompt", () => {
    const rendered = renderTelegramInteraction(
      {
        call: {
          callId: "call_mail",
          input: { to: "ana@example.com", subject: "Q3 numbers", cc: ["bo@example.com"] },
          name: "gmail__send_message",
        },
        request: {
          kind: "approval",
          options: [
            { id: "approve", label: "Approve" },
            { id: "deny", label: "Deny" },
          ],
          prompt: "Approve Gmail send?",
        },
        status: "open",
        turnId: "turn_0",
        stepIndex: 0,
        interactionId: "approval_mail",
      },
      {},
    );

    expect(rendered.text).toBe(
      'Approve Gmail send?\n\nto: ana@example.com\nsubject: Q3 numbers\ncc: ["bo@example.com"]',
    );
  });

  it("lists the first 10 input fields, counts the rest, and keeps within 4000 characters", () => {
    const input = Object.fromEntries(
      Array.from({ length: 12 }, (_, index) => [`field${index}`, "v".repeat(1000)]),
    );
    const rendered = renderTelegramInteraction(
      {
        call: { callId: "call_many", input, name: "bulk" },
        request: {
          kind: "approval",
          options: [
            { id: "approve", label: "Approve" },
            { id: "deny", label: "Deny" },
          ],
          prompt: "Approve bulk?",
        },
        status: "open",
        turnId: "turn_0",
        stepIndex: 0,
        interactionId: "approval_many",
      },
      {},
    );

    expect(rendered.text.length).toBeLessThanOrEqual(4000);
    expect(rendered.text.startsWith("Approve bulk?\n\nfield0: vvv")).toBe(true);
    expect(rendered.text).toContain("\nfield9: v");
    expect(rendered.text).not.toContain("field10");
    expect(rendered.text.endsWith("\n+2 more fields")).toBe(true);
  });

  it("shows a non-object approval input as pretty JSON", () => {
    const rendered = renderTelegramInteraction(
      {
        call: { callId: "call_list", input: ["a", "b"], name: "list_tool" },
        request: {
          kind: "approval",
          options: [
            { id: "approve", label: "Approve" },
            { id: "deny", label: "Deny" },
          ],
          prompt: "Approve list?",
        },
        status: "open",
        turnId: "turn_0",
        stepIndex: 0,
        interactionId: "approval_list",
      },
      {},
    );

    expect(rendered.text).toBe(`Approve list?\n\n${JSON.stringify(["a", "b"], null, 2)}`);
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

describe("takeTelegramResolvedPrompt", () => {
  it("keeps only the most recent settled prompts and their callbacks", () => {
    const state: TelegramHitlState = {};
    for (let index = 0; index < 51; index++) {
      const request = {
        call: { callId: `call_${index}`, input: {}, name: "ask_question" },
        request: { kind: "question", options: [{ id: "yes", label: "Yes" }], prompt: "Ok?" },
        status: "open",
        turnId: "turn_0",
        stepIndex: 0,
        interactionId: `request_${index}`,
      } as const;
      const rendered = renderTelegramInteraction(request, state);
      registerTelegramHitlPrompt(state, request, { messageId: `${index}`, text: rendered.text });
      takeTelegramResolvedPrompt(state, {
        interactionId: request.interactionId,
        kind: "question",
        outcome: "accepted",
      });
    }

    expect(Object.keys(state.settledHitlMessageIds ?? {})).toHaveLength(50);
    expect(state.settledHitlMessageIds?.request_0).toBeUndefined();
    expect(Object.keys(state.hitlCallbacks ?? {})).toHaveLength(50);
    expect(resolveTelegramAnswers(state, [telegramCallbackAnswer("eve:0", "0")])).toEqual([]);
    expect(resolveTelegramAnswers(state, [telegramCallbackAnswer("eve:1", "1")])).toEqual([
      { interactionId: "request_1", optionId: "yes" },
    ]);
  });

  it("drops a pending ForceReply prompt once its request settles", () => {
    const state: TelegramHitlState = {};
    registerTelegramFreeformPrompt(state, { messageId: "99", requestId: "call_1" });
    takeTelegramResolvedPrompt(state, {
      interactionId: "call_1",
      kind: "question",
      outcome: "withdrawn",
    });

    expect(state.pendingFreeformReplies).toEqual({});
  });
});
