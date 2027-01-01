import type { MessageContent } from "#shared/message-content.js";

import { resolvedPromptLabel } from "#channel/resolved-prompt.js";
import type { RequestSettlement } from "#channel/interaction-prompts.js";
import { type Answer, parseAnswer, parseAnswers, type ValidatedAnswer } from "#shared/input.js";
import type { InteractionOption } from "#protocol/session-events/families/interaction.js";
import type { Interaction } from "#channel/interaction-prompts.js";
import { chunk, truncate } from "#channel/text.js";

export const TELEGRAM_HITL_CALLBACK_PREFIX = "eve:";

export const TELEGRAM_CALLBACK_RESPONSE_PREFIX = "telegram_callback:";

export const TELEGRAM_REPLY_RESPONSE_PREFIX = "telegram_reply:";

const TELEGRAM_BUTTON_LABEL_MAX_LENGTH = 64;
const TELEGRAM_INPUT_PLACEHOLDER_MAX_LENGTH = 64;
const TELEGRAM_PROMPT_MAX_LENGTH = 4000;
const TELEGRAM_TRUNCATED_APPROVAL_NOTE =
  "\n\n[Approval prompt was truncated to fit Telegram's 4,000-character limit; approve from another channel or deny here.]";
const TELEGRAM_INLINE_ROW_SIZE = 2;
const TELEGRAM_TOOL_INPUT_MAX_FIELDS = 10;
const TELEGRAM_TOOL_INPUT_SEPARATOR = "\n\n";
const TELEGRAM_RESOLVED_LABEL_MAX_LENGTH = 90;
const TELEGRAM_SETTLED_PROMPTS_MAX = 50;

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
  /** @internal Message id of each recently settled prompt, keyed by requestId, so late presses on it still resolve. */
  settledHitlMessageIds?: Record<string, string>;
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
  const promptTruncated = request.request.prompt.length > TELEGRAM_PROMPT_MAX_LENGTH;
  const omitApprove = promptTruncated && request.request.kind === "approval";
  const options = omitApprove
    ? request.request.options?.filter((option) => option.id !== "approve")
    : request.request.options;
  const text = omitApprove
    ? `${truncate(request.request.prompt, TELEGRAM_PROMPT_MAX_LENGTH - TELEGRAM_TRUNCATED_APPROVAL_NOTE.length)}${TELEGRAM_TRUNCATED_APPROVAL_NOTE}`
    : withToolInput(request, truncate(request.request.prompt, TELEGRAM_PROMPT_MAX_LENGTH));
  if (options && options.length > 0) {
    const buttons = options.map((option) => ({
      callback_data: registerTelegramCallback(state, {
        optionId: option.id,
        interactionId: request.interactionId,
      }),
      text: truncate(option.label, TELEGRAM_BUTTON_LABEL_MAX_LENGTH),
    }));
    return {
      replyMarkup: {
        inline_keyboard: chunk(buttons, TELEGRAM_INLINE_ROW_SIZE),
      },
      text,
    };
  }

  return {
    freeformRequestId: request.interactionId,
    replyMarkup: {
      force_reply: true,
      input_field_placeholder: truncate("Type your answer", TELEGRAM_INPUT_PLACEHOLDER_MAX_LENGTH),
      selective: true,
    },
    text,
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
  state.pendingFreeformReplies = Object.fromEntries(
    Object.entries(state.pendingFreeformReplies ?? {}).filter(
      ([, requestId]) => requestId !== resolution.interactionId,
    ),
  );
  const prompt = state.hitlPrompts?.[resolution.interactionId];
  if (prompt === undefined) return undefined;
  const { [resolution.interactionId]: _, ...rest } = state.hitlPrompts ?? {};
  state.hitlPrompts = rest;
  const settled = Object.entries({
    ...state.settledHitlMessageIds,
    [resolution.interactionId]: prompt.messageId,
  }).slice(-TELEGRAM_SETTLED_PROMPTS_MAX);
  state.settledHitlMessageIds = Object.fromEntries(settled);
  state.hitlCallbacks = Object.fromEntries(
    Object.entries(state.hitlCallbacks ?? {}).filter(
      ([, answer]) =>
        state.hitlPrompts?.[answer.interactionId] !== undefined ||
        state.settledHitlMessageIds?.[answer.interactionId] !== undefined,
    ),
  );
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

export function telegramCallbackAnswer(callbackData: string, messageId: string): ValidatedAnswer {
  return parseAnswer({
    interactionId: `${TELEGRAM_CALLBACK_RESPONSE_PREFIX}${messageId}:${callbackData}`,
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
      const callback = response.interactionId.slice(TELEGRAM_CALLBACK_RESPONSE_PREFIX.length);
      const separator = callback.indexOf(":");
      if (separator < 0) continue;
      const messageId = callback.slice(0, separator);
      const mapped = state.hitlCallbacks?.[callback.slice(separator + 1)];
      if (mapped === undefined) continue;
      const postedMessageId =
        state.hitlPrompts?.[mapped.interactionId]?.messageId ??
        state.settledHitlMessageIds?.[mapped.interactionId];
      if (postedMessageId === messageId) resolved.push(mapped);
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

function withToolInput(request: Interaction, prompt: string): string {
  if (request.request.kind !== "approval") return prompt;
  const budget = TELEGRAM_PROMPT_MAX_LENGTH - prompt.length - TELEGRAM_TOOL_INPUT_SEPARATOR.length;
  const preview = formatToolInputPreview(request.call?.input, budget);
  return preview === undefined ? prompt : `${prompt}${TELEGRAM_TOOL_INPUT_SEPARATOR}${preview}`;
}

function formatToolInputPreview(input: unknown, budget: number): string | undefined {
  if (input === undefined || input === null || budget <= 0) return undefined;

  if (typeof input !== "object" || Array.isArray(input)) {
    const json = JSON.stringify(input, null, 2);
    return json === undefined ? undefined : truncate(json, budget);
  }

  const entries = Object.entries(input as Record<string, unknown>).filter(
    ([, value]) => value !== undefined,
  );
  if (entries.length === 0) return undefined;

  const hidden = Math.max(0, entries.length - TELEGRAM_TOOL_INPUT_MAX_FIELDS);
  const moreLine = hidden > 0 ? `\n+${hidden} more field${hidden === 1 ? "" : "s"}` : "";
  const fields = entries.slice(0, TELEGRAM_TOOL_INPUT_MAX_FIELDS).map(([name, value]) => ({
    label: `${name || '""'}: `,
    value: typeof value === "string" ? value : (JSON.stringify(value) ?? String(value)),
  }));
  const fixedLength =
    moreLine.length +
    (fields.length - 1) +
    fields.reduce((total, field) => total + field.label.length, 0);
  const cap = fairShareCap(
    fields.map((field) => field.value.length),
    budget - fixedLength,
  );
  const lines = fields.map(
    ({ label, value }) => `${label}${truncate(value, Math.max(cap, "...".length))}`,
  );
  return truncate(`${lines.join("\n")}${moreLine}`, budget);
}

function fairShareCap(lengths: readonly number[], budget: number): number {
  const sorted = lengths.toSorted((a, b) => a - b);
  let remaining = budget;
  for (const [index, length] of sorted.entries()) {
    const share = Math.floor(remaining / (sorted.length - index));
    if (length > share) return share;
    remaining -= length;
  }
  return Number.POSITIVE_INFINITY;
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
