import { formatOptionLine, formatPromptWithOverflowingOptions } from "#channel/resolve-text.js";
import { resolvedPromptLabel, responderName } from "#channel/resolved-prompt.js";
import { optionStyle, type RequestSettlement } from "#channel/interaction-prompts.js";
import type { Interaction } from "#channel/interaction-prompts.js";
import type { CardChild } from "#compiled/chat/index.js";
import { Actions, Button, Card, CardText } from "#compiled/chat/index.js";

const FREEFORM_HINT = "Reply with your answer.";
const CHAT_SDK_CARD_TEXT_MAX_LENGTH = 3000;

export function renderInteractions(
  requests: readonly Interaction[],
  inputActionPrefix: string,
  resolved: Readonly<Record<string, RequestSettlement>> = {},
  names?: Readonly<Record<string, string>>,
) {
  const outcome = (request: Interaction) => {
    const resolution = resolved[request.interactionId];
    return resolution === undefined
      ? undefined
      : resolvedPromptLabel(resolution, request.request.options, responderName(names, resolution));
  };
  return {
    card: Card({
      children: requests.flatMap((request) => {
        const label = outcome(request);
        return label === undefined
          ? renderInteraction(request, inputActionPrefix)
          : [CardText(request.request.prompt), CardText(label)];
      }),
    }),
    fallbackText: requests
      .map((request) => {
        const label = outcome(request);
        return label === undefined
          ? renderInteractionText(request)
          : `${request.request.prompt}\n\n${label}`;
      })
      .join("\n\n"),
  };
}

export function renderRetiredInputRequest(label: string) {
  return { card: Card({ children: [CardText(label)] }), fallbackText: label };
}

function renderInteractionText(request: Interaction): string {
  const options = request.request.options ?? [];
  if (options.length === 0) return `${request.request.prompt}\n\n${FREEFORM_HINT}`;
  return [
    request.request.prompt,
    "",
    ...options.map(formatOptionLine),
    "",
    request.request.allowFreeform === true
      ? "Reply with a number, or with your own answer."
      : "Reply with a number to choose.",
  ].join("\n");
}

function renderInteraction(request: Interaction, inputActionPrefix: string) {
  const options = request.request.options;
  const promptText =
    formatPromptWithOverflowingOptions(request.request.prompt, options, {
      descriptionMaxLength: 0,
      maxLength: CHAT_SDK_CARD_TEXT_MAX_LENGTH,
    }) ?? request.request.prompt;
  const children: CardChild[] = [CardText(promptText)];
  if (options && options.length > 0) {
    children.push(
      Actions(
        options.map((option) =>
          Button({
            id: encodeInputAction(inputActionPrefix, request.interactionId, option.id),
            label: option.label,
            style: optionStyle(option),
            value: option.id,
          }),
        ),
      ),
    );
    if (request.request.allowFreeform === true)
      children.push(CardText("Or reply with your own answer."));
    return children;
  }
  children.push(CardText(FREEFORM_HINT));
  return children;
}

function encodeInputAction(prefix: string, requestId: string, optionId: string): string {
  return `${prefix}${encodeURIComponent(requestId)}:${encodeURIComponent(optionId)}`;
}

export function decodeInputAction(
  actionId: string,
  prefix: string,
  value: string | undefined,
): { interactionId: string; optionId: string } | null {
  if (!actionId.startsWith(prefix)) return null;
  const encoded = actionId.slice(prefix.length);
  const separator = encoded.indexOf(":");
  if (separator <= 0) return null;
  try {
    const requestId = decodeURIComponent(encoded.slice(0, separator));
    const optionId = value ?? decodeURIComponent(encoded.slice(separator + 1));
    return { interactionId: requestId, optionId };
  } catch {
    return null;
  }
}
