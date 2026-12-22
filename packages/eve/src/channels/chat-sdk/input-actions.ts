import { resolvedPromptLabel, responderName } from "#channel/resolved-prompt.js";
import { optionStyle, type RequestSettlement } from "#channel/interaction-prompts.js";
import type { Interaction } from "#channel/interaction-prompts.js";
import type { Answer } from "#shared/input.js";
import type { CardChild } from "chat";
import { Actions, Button, Card, CardText } from "chat";

const FREEFORM_HINT = "Reply with your answer.";

const CARD_ACTION_KEY = /^(\d+)\.(\d+)$/u;

const CARD_ACTION_ANSWER_PREFIX = "chat_sdk_card:";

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
      children: requests.flatMap((request, requestIndex) => {
        const label = outcome(request);
        return label === undefined
          ? renderInteraction(request, requestIndex, inputActionPrefix)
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
    ...options.map((option, index) => {
      const description = option.description ? ` - ${option.description}` : "";
      return `${index + 1}. ${option.label}${description}`;
    }),
    "",
    request.request.allowFreeform === true
      ? "Reply with a number, or with your own answer."
      : "Reply with a number to choose.",
  ].join("\n");
}

function renderInteraction(request: Interaction, requestIndex: number, inputActionPrefix: string) {
  const children: CardChild[] = [CardText(request.request.prompt)];
  if (request.request.options && request.request.options.length > 0) {
    children.push(
      Actions(
        request.request.options.map((option, optionIndex) =>
          Button({
            id: `${inputActionPrefix}${requestIndex}.${optionIndex}`,
            label: option.label,
            style: optionStyle(option),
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

export function decodeInputAction(
  actionId: string,
  prefix: string,
  value: string | undefined,
  messageId: string | undefined,
): Answer | null {
  if (!actionId.startsWith(prefix)) return null;
  const encoded = actionId.slice(prefix.length);
  if (CARD_ACTION_KEY.test(encoded)) {
    if (!messageId) return null;
    return {
      interactionId: `${CARD_ACTION_ANSWER_PREFIX}${encoded}:${messageId}`,
      optionId: encoded,
    };
  }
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

export interface SettledCardRequest {
  readonly interactionId: string;
  readonly optionIds: readonly string[];
}

export function resolveCardActionAnswer(
  cards: Readonly<Record<string, { readonly requests: readonly Interaction[] }>> | undefined,
  answer: Answer,
  settledCards?: Readonly<Record<string, readonly SettledCardRequest[]>>,
): Answer {
  if (!answer.interactionId.startsWith(CARD_ACTION_ANSWER_PREFIX)) return answer;
  const rest = answer.interactionId.slice(CARD_ACTION_ANSWER_PREFIX.length);
  const separator = rest.indexOf(":");
  const key = CARD_ACTION_KEY.exec(rest.slice(0, separator));
  if (separator <= 0 || key === null) return answer;
  const messageId = rest.slice(separator + 1);
  const requestIndex = Number(key[1]);
  const optionIndex = Number(key[2]);
  const request = cards?.[messageId]?.requests[requestIndex];
  const option = request?.request.options?.[optionIndex];
  if (request !== undefined && option !== undefined) {
    return { interactionId: request.interactionId, optionId: option.id };
  }
  const settled = settledCards?.[messageId]?.[requestIndex];
  const settledOptionId = settled?.optionIds[optionIndex];
  return settled === undefined || settledOptionId === undefined
    ? answer
    : { interactionId: settled.interactionId, optionId: settledOptionId };
}
