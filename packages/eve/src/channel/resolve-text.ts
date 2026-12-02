import type {
  InteractionOption,
  InteractionRequest,
} from "#protocol/session-events/families/interaction.js";
import { truncate } from "#public/channels/text.js";
import type { Answer } from "#shared/input.js";

const PROMPT_OPTIONS_SEPARATOR = "\n\n";
const MIN_OPTION_LINE_BUDGET = 4;

interface TextResolvable {
  readonly interactionId: string;
  readonly request: Pick<InteractionRequest, "allowFreeform" | "options">;
}

export interface OptionOverflowLimits {
  readonly descriptionMaxLength?: number;
  readonly labelMaxLength?: number;
  readonly maxLength: number;
}

export function formatOptionLine(option: InteractionOption, index: number): string {
  const description = option.description?.trim();
  return description && description.length > 0
    ? `${index + 1}. ${option.label} - ${description}`
    : `${index + 1}. ${option.label}`;
}

export function renderTextInteraction(
  request: Pick<InteractionRequest, "options" | "prompt">,
): string {
  const lines = [request.prompt];
  if (request.options !== undefined && request.options.length > 0) {
    lines.push("", ...request.options.map(formatOptionLine));
  }
  return lines.join("\n");
}

export function formatOverflowingOptions(
  options: readonly InteractionOption[] | undefined,
  limits: OptionOverflowLimits,
): string | undefined {
  if (!optionsOverflowControl(options, limits)) return undefined;
  return formatBoundedOptions(options, limits.maxLength);
}

export function formatPromptWithOverflowingOptions(
  prompt: string,
  options: readonly InteractionOption[] | undefined,
  limits: OptionOverflowLimits,
): string | undefined {
  if (!optionsOverflowControl(options, limits)) return undefined;
  if (prompt.length === 0) return formatBoundedOptions(options, limits.maxLength);
  const available = limits.maxLength - PROMPT_OPTIONS_SEPARATOR.length;
  if (available <= 0) return truncate(prompt, limits.maxLength);
  const optionsBudget = Math.max(available - prompt.length, Math.floor(available / 2));
  const boundedOptions = formatBoundedOptions(options, optionsBudget);
  const promptText = truncate(prompt, available - boundedOptions.length);
  return `${promptText}${PROMPT_OPTIONS_SEPARATOR}${boundedOptions}`;
}

function optionsOverflowControl(
  options: readonly InteractionOption[] | undefined,
  limits: Pick<OptionOverflowLimits, "descriptionMaxLength" | "labelMaxLength">,
): options is readonly InteractionOption[] {
  if (options === undefined || options.length === 0) return false;
  const labelMaxLength = limits.labelMaxLength ?? Number.POSITIVE_INFINITY;
  const descriptionMaxLength = limits.descriptionMaxLength ?? 0;
  return options.some((option) => {
    if (option.label.length > labelMaxLength) return true;
    const description = option.description?.trim();
    return (
      description !== undefined &&
      description.length > 0 &&
      option.description!.length > descriptionMaxLength
    );
  });
}

function formatBoundedOptions(options: readonly InteractionOption[], maxLength: number): string {
  const lines = options.map(formatOptionLine);
  const full = lines.join("\n");
  if (full.length <= maxLength) return full;
  const budget = maxLength - (lines.length - 1);
  if (budget < lines.length * MIN_OPTION_LINE_BUDGET) {
    return truncate(full, maxLength);
  }
  const sorted = lines.map((line) => line.length).sort((a, b) => a - b);
  let remaining = budget;
  let cap = budget;
  for (let index = 0; index < sorted.length; index += 1) {
    const share = Math.floor(remaining / (sorted.length - index));
    if (sorted[index]! <= share) {
      remaining -= sorted[index]!;
    } else {
      cap = share;
      break;
    }
  }
  if (cap < MIN_OPTION_LINE_BUDGET) return truncate(full, maxLength);
  const bounded = lines.map((line) => truncate(line, cap)).join("\n");
  return bounded.length <= maxLength ? bounded : truncate(bounded, maxLength);
}

export function answerFromText(text: string, interaction: TextResolvable): Answer | undefined {
  const { interactionId, request } = interaction;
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
    request.allowFreeform === true || request.options === undefined || request.options.length === 0;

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

  const numericIndex = Number(normalized);
  if (Number.isInteger(numericIndex) && numericIndex > 0 && numericIndex <= options.length) {
    return options[numericIndex - 1];
  }

  return undefined;
}
