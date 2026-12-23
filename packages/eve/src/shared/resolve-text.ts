import type {
  InteractionOption,
  InteractionRequest,
} from "#protocol/session-events/families/interaction.js";
import type { Answer } from "#shared/input.js";

interface TextResolvable {
  readonly interactionId: string;
  readonly request: Pick<InteractionRequest, "acceptsTypedAnswers" | "allowFreeform" | "options">;
}

export function allowsPositionalReply(options: readonly InteractionOption[] | undefined): boolean {
  return options !== undefined && options.length > 0 && !options.some(isNumberNamed);
}

export function textReplyInstruction(
  request: Pick<InteractionRequest, "allowFreeform" | "options">,
): string {
  const choice = allowsPositionalReply(request.options) ? "a number" : "an option";
  return request.allowFreeform === true
    ? `Reply with ${choice}, or with your own answer.`
    : `Reply with ${choice} to choose.`;
}

export function renderTextInteraction(
  request: Pick<InteractionRequest, "options" | "prompt">,
): string {
  const lines = [request.prompt];
  if (request.options !== undefined && request.options.length > 0) {
    const numbered = allowsPositionalReply(request.options);
    lines.push(
      "",
      ...request.options.map((option, index) => {
        const description = option.description ? ` - ${option.description}` : "";
        const marker = numbered ? `${index + 1}.` : "-";
        return `${marker} ${option.label}${description}`;
      }),
    );
  }
  return lines.join("\n");
}

export function answerFromText(
  text: string,
  interaction: TextResolvable,
  options?: { readonly ignoreTypedAnswersGate?: boolean },
): Answer | undefined {
  const { interactionId, request } = interaction;
  if (!options?.ignoreTypedAnswersGate && request.acceptsTypedAnswers === false) {
    return undefined;
  }
  const trimmed = text.trim();
  if (trimmed.length === 0) {
    return undefined;
  }

  const normalized = trimmed.toLowerCase();

  if (request.options !== undefined && request.options.length > 0) {
    const matched = matchOption(normalized, request.options);
    if (matched !== undefined) {
      return { interactionId, optionId: matched.id };
    }
  }

  const acceptsFreeform =
    request.allowFreeform !== false &&
    (request.allowFreeform === true ||
      request.options === undefined ||
      request.options.length === 0);

  if (acceptsFreeform) {
    return { interactionId, text: trimmed };
  }

  return undefined;
}

function matchOption(
  normalized: string,
  options: readonly InteractionOption[],
): InteractionOption | undefined {
  const byId = options.find((o) => o.id.toLowerCase() === normalized);
  if (byId !== undefined) {
    return byId;
  }

  const byLabel = options.find((o) => o.label.toLowerCase() === normalized);
  if (byLabel !== undefined) {
    return byLabel;
  }

  if (!POSITION_PATTERN.test(normalized) || !allowsPositionalReply(options)) {
    return undefined;
  }
  const position = Number(normalized);
  if (position > 0 && position <= options.length) {
    return options[position - 1];
  }

  return undefined;
}

const POSITION_PATTERN = /^\d+$/;

function isNumberNamed(option: InteractionOption): boolean {
  return POSITION_PATTERN.test(option.id.trim()) || POSITION_PATTERN.test(option.label.trim());
}
