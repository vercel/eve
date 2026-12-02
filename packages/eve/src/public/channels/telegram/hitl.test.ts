import { describe, expect, it } from "vitest";

import { TELEGRAM_MESSAGE_TEXT_MAX_LENGTH } from "#public/channels/telegram/api.js";
import {
  TELEGRAM_CALLBACK_RESPONSE_PREFIX,
  TELEGRAM_REPLY_RESPONSE_PREFIX,
  isTelegramSyntheticResponse,
  registerTelegramFreeformPrompt,
  renderTelegramInteraction,
  resolveTelegramAnswers,
  telegramReplyAnswer,
  telegramResolvedPromptText,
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

  it("omits Approve and warns when an approval prompt exceeds Telegram's prompt limit", () => {
    const state: TelegramHitlState = {};
    const rendered = renderTelegramInteraction(
      approvalInteraction({ prompt: "a".repeat(4500) }),
      state,
    );

    expect(rendered.replyMarkup).toEqual({
      inline_keyboard: [[{ callback_data: "eve:0", text: "Deny" }]],
    });
    expect(state.hitlCallbacks).toEqual({
      "eve:0": { interactionId: "approval_1", optionId: "deny" },
    });
    expect(rendered.freeformRequestId).toBeUndefined();
    expect(rendered.text.length).toBeLessThanOrEqual(4000);
    expect(rendered.text).toContain("...");
    expect(rendered.text).toContain("Approve is unavailable");
    expect(
      telegramResolvedPromptText(rendered.text, `Cancelled by ${"x".repeat(120)}`).length,
    ).toBeLessThanOrEqual(TELEGRAM_MESSAGE_TEXT_MAX_LENGTH);
  });

  it("keeps Approve for approvals within the prompt limit and for truncated questions", () => {
    const fittingApproval = renderTelegramInteraction(
      approvalInteraction({ prompt: "a".repeat(4000) }),
      {},
    );

    expect(fittingApproval.text).toBe("a".repeat(4000));
    expect(fittingApproval.replyMarkup).toEqual({
      inline_keyboard: [
        [
          { callback_data: "eve:0", text: "Approve" },
          { callback_data: "eve:1", text: "Deny" },
        ],
      ],
    });

    const longQuestion = renderTelegramInteraction(
      approvalInteraction({
        kind: "question",
        options: [
          { id: "approve", label: "Approve" },
          { id: "cancel", label: "Cancel" },
        ],
        prompt: "q".repeat(4500),
      }),
      {},
    );

    expect(longQuestion.replyMarkup).toEqual({
      inline_keyboard: [
        [
          { callback_data: "eve:0", text: "Approve" },
          { callback_data: "eve:1", text: "Cancel" },
        ],
      ],
    });
  });

  it("omits reply markup instead of falling back to ForceReply when no approval options remain", () => {
    const state: TelegramHitlState = {};
    const rendered = renderTelegramInteraction(
      approvalInteraction({
        options: [{ id: "approve", label: "Approve" }],
        prompt: "a".repeat(4500),
      }),
      state,
    );

    expect(rendered.replyMarkup).toBeUndefined();
    expect(rendered.freeformRequestId).toBeUndefined();
    expect(state.hitlCallbacks).toBeUndefined();
    expect(rendered.text.length).toBeLessThanOrEqual(4000);
    expect(rendered.text).toContain("Approve is unavailable");
  });
});

function approvalInteraction(
  overrides: Partial<Parameters<typeof renderTelegramInteraction>[0]["request"]>,
): Parameters<typeof renderTelegramInteraction>[0] {
  return {
    call: { callId: "call_1", input: {}, name: "send_email" },
    interactionId: "approval_1",
    request: {
      display: "confirmation",
      kind: "approval",
      options: [
        { id: "approve", label: "Approve" },
        { id: "deny", label: "Deny" },
      ],
      prompt: "Send email?",
      ...overrides,
    },
    status: "open",
    stepIndex: 0,
    turnId: "turn_0",
  };
}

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
