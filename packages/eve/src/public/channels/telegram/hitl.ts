import type { MessageContent } from "#shared/message-content.js";

import { resolvedPromptLabel } from "#channel/resolved-prompt.js";
import type { RequestSettlement } from "#channel/interaction-prompts.js";
import { type Answer, parseAnswer, parseAnswers, type ValidatedAnswer } from "#shared/input.js";
import type { InteractionOption } from "#protocol/session-events/families/interaction.js";
import type { Interaction } from "#channel/interaction-prompts.js";
import { chunk, truncate } from "#public/channels/text.js";

export const TELEGRAM_HITL_CALLBACK_PREFIX = "eve:";

export const TELEGRAM_CALLBACK_RESPONSE_PREFIX = "telegram_callback:";

export const TELEGRAM_REPLY_RESPONSE_PREFIX = "telegram_reply:";

const TELEGRAM_BUTTON_LABEL_MAX_LENGTH = 64;
const TELEGRAM_INPUT_PLACEHOLDER_MAX_LENGTH = 64;
const TELEGRAM_PROMPT_MAX_LENGTH = 4000;
const TELEGRAM_INLINE_ROW_SIZE = 2;
const TELEGRAM_RESOLVED_LABEL_MAX_LENGTH = 90;
const TELEGRAM_TRUNCATED_APPROVAL_NOTICE =
  "This approval prompt was too long to show in full. Approve is unavailable.";

/**
 * Durable state the Telegram channel keeps for posted input requests. Telegram
 * caps `callback_data` at 64 bytes, so buttons carry compact ids instead of answers.
 */
export interface TelegramHitlState {
  /** @internal Answer behind each compact callback id. */
  hitlCallbacks?: Record<string, Answer>;
  /** @internal Monotonic counter for the next compact callback id. */
  nextHitlCallbackId?: number;
  /** @internal Awaiting request id behind each posted `ForceReply` prompt, by message id. */
  pendingFreeformReplies?: Record<string, string>;
  /** @internal Posted prompts with inline keyboards, keyed by requestId, until eve resolves them. */
  hitlPrompts?: Record<string, TelegramHitlPrompt>;
}

/** What a posted prompt needs so its message can be edited once eve resolves it. */
export interface TelegramHitlPrompt {
  readonly messageId: string;
  readonly options: readonly Pick<InteractionOption, "id" | "label">[];
  readonly text: string;
}

/**
 * Rendered Telegram message body for one pending input request.
 * `freeformRequestId` is set only for ForceReply prompts (option-less requests).
 * After posting such a prompt, call {@link registerTelegramFreeformPrompt}.
 * Option requests instead carry an inline-keyboard `replyMarkup`.
 */
export interface TelegramInteractionMessage {
  readonly freeformRequestId?: string;
  readonly replyMarkup?: Readonly<Record<string, unknown>>;
  readonly text: string;
}

export function renderTelegramInteraction(
  request: Interaction,
  state: TelegramHitlState,
): TelegramInteractionMessage {
  const options = request.request.options;
  if (options && options.length > 0) {
    const truncatedApproval = isTruncatedApproval(request);
    const visibleOptions = truncatedApproval
      ? options.filter((option) => option.id !== "approve")
      : options;
    const buttons = visibleOptions.map((option) => ({
      callback_data: registerTelegramCallback(state, {
        optionId: option.id,
        interactionId: request.interactionId,
      }),
      text: truncate(option.label, TELEGRAM_BUTTON_LABEL_MAX_LENGTH),
    }));
    const text = truncatedApproval
      ? renderTruncatedApprovalPrompt(request.request.prompt)
      : truncate(request.request.prompt, TELEGRAM_PROMPT_MAX_LENGTH);
    return buttons.length > 0
      ? {
          replyMarkup: {
            inline_keyboard: chunk(buttons, TELEGRAM_INLINE_ROW_SIZE),
          },
          text,
        }
      : { text };
  }

  return {
    freeformRequestId: request.interactionId,
    replyMarkup: {
      force_reply: true,
      input_field_placeholder: truncate("Type your answer", TELEGRAM_INPUT_PLACEHOLDER_MAX_LENGTH),
      selective: true,
    },
    text: truncate(request.request.prompt, TELEGRAM_PROMPT_MAX_LENGTH),
  };
}

export function registerTelegramFreeformPrompt(
  state: TelegramHitlState,
  input: { readonly messageId: string; readonly requestId: string },
): void {
  state.pendingFreeformReplies = {
    ...state.pendingFreeformReplies,
    [input.messageId]: input.requestId,
  };
}

export function registerTelegramHitlPrompt(
  state: TelegramHitlState,
  request: Interaction,
  posted: { readonly messageId: string; readonly text: string },
): void {
  state.hitlPrompts = {
    ...state.hitlPrompts,
    [request.interactionId]: {
      ...posted,
      options: (request.request.options ?? []).map(({ id, label }) => ({ id, label })),
    },
  };
}

export function takeTelegramResolvedPrompt(
  state: TelegramHitlState,
  resolution: RequestSettlement,
  by?: string,
): { readonly messageId: string; readonly text: string } | undefined {
  const prompt = state.hitlPrompts?.[resolution.interactionId];
  if (prompt === undefined) return undefined;
  const { [resolution.interactionId]: _, ...rest } = state.hitlPrompts ?? {};
  state.hitlPrompts = rest;
  return {
    messageId: prompt.messageId,
    text: telegramResolvedPromptText(
      prompt.text,
      resolvedPromptLabel(resolution, prompt.options, by),
    ),
  };
}

export function telegramResolvedPromptText(promptText: string, label: string): string {
  return `${promptText}\n\n${truncate(label, TELEGRAM_RESOLVED_LABEL_MAX_LENGTH)}`;
}

export function telegramCallbackAnswer(callbackData: string): ValidatedAnswer {
  return parseAnswer({
    interactionId: `${TELEGRAM_CALLBACK_RESPONSE_PREFIX}${callbackData}`,
    optionId: "selected",
  });
}

export function telegramReplyAnswer(input: {
  readonly messageId: string;
  readonly text: string;
}): ValidatedAnswer {
  return parseAnswer({
    interactionId: `${TELEGRAM_REPLY_RESPONSE_PREFIX}${input.messageId}`,
    text: input.text,
  });
}

export function telegramReplyAnswers(
  replyToBotMessageId: unknown,
  message: MessageContent | undefined,
): ValidatedAnswer[] {
  if (typeof replyToBotMessageId !== "string") return [];
  const text =
    typeof message === "string"
      ? message
      : (message ?? []).flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n");
  if (text.trim().length === 0) return [];
  return [telegramReplyAnswer({ messageId: replyToBotMessageId, text })];
}

export function isTelegramSyntheticResponse(response: Answer): boolean {
  return (
    response.interactionId.startsWith(TELEGRAM_CALLBACK_RESPONSE_PREFIX) ||
    response.interactionId.startsWith(TELEGRAM_REPLY_RESPONSE_PREFIX)
  );
}

export function resolveTelegramAnswers(
  state: TelegramHitlState,
  responses: readonly Answer[],
): ValidatedAnswer[] {
  const resolved: Answer[] = [];

  for (const response of responses) {
    if (response.interactionId.startsWith(TELEGRAM_CALLBACK_RESPONSE_PREFIX)) {
      const callbackData = response.interactionId.slice(TELEGRAM_CALLBACK_RESPONSE_PREFIX.length);
      const mapped = state.hitlCallbacks?.[callbackData];
      if (mapped !== undefined) resolved.push(mapped);
      continue;
    }

    if (response.interactionId.startsWith(TELEGRAM_REPLY_RESPONSE_PREFIX)) {
      const messageId = response.interactionId.slice(TELEGRAM_REPLY_RESPONSE_PREFIX.length);
      const requestId = state.pendingFreeformReplies?.[messageId];
      if (requestId !== undefined && response.text !== undefined) {
        resolved.push({ interactionId: requestId, text: response.text });
        delete state.pendingFreeformReplies?.[messageId];
      }
      continue;
    }

    resolved.push(response);
  }

  return [...parseAnswers(resolved)];
}

function isTruncatedApproval(request: Interaction): boolean {
  return (
    request.request.kind === "approval" &&
    request.request.prompt.length > TELEGRAM_PROMPT_MAX_LENGTH
  );
}

function renderTruncatedApprovalPrompt(prompt: string): string {
  const bodyMaxLength = TELEGRAM_PROMPT_MAX_LENGTH - TELEGRAM_TRUNCATED_APPROVAL_NOTICE.length - 2;
  return `${truncate(prompt, bodyMaxLength)}\n\n${TELEGRAM_TRUNCATED_APPROVAL_NOTICE}`;
}

function registerTelegramCallback(state: TelegramHitlState, response: Answer): string {
  const next = state.nextHitlCallbackId ?? 0;
  state.nextHitlCallbackId = next + 1;
  const callbackData = `${TELEGRAM_HITL_CALLBACK_PREFIX}${next.toString(36)}`;
  state.hitlCallbacks = {
    ...state.hitlCallbacks,
    [callbackData]: response,
  };
  return callbackData;
}
