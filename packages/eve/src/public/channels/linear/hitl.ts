import { renderTextInteraction } from "#channel/resolve-text.js";
import type { Interaction } from "#channel/interaction-prompts.js";
import type { JsonObject } from "#shared/json.js";

export function renderLinearInteractions(requests: readonly Interaction[]): string {
  return requests.map(renderLinearInteraction).join("\n\n");
}

export function renderLinearPromptReminder(request: Interaction): string {
  const rendered = renderLinearInteractions([request]);
  const options = request.request.options;
  if (options === undefined || options.length === 0) return rendered;
  const choices = formatChoiceList(options.map((option) => option.label));
  return [
    `Your message is waiting until this request is resolved. Choose ${choices}, or reply with an option name or number.`,
    rendered,
  ].join("\n\n");
}

function formatChoiceList(labels: readonly string[]): string {
  if (labels.length === 1) return labels[0]!;
  if (labels.length === 2) return `${labels[0]} or ${labels[1]}`;
  return `${labels.slice(0, -1).join(", ")}, or ${labels.at(-1)}`;
}

export function linearInteractionSignal(requests: readonly Interaction[]): {
  readonly signal?: "select";
  readonly signalMetadata?: JsonObject;
} {
  const request = requests.length === 1 ? requests[0] : undefined;
  if (request?.request.options === undefined || request.request.options.length === 0) return {};

  return {
    signal: "select",
    signalMetadata: {
      options: request.request.options.map((option) => ({
        label: option.label,
        value: option.id,
      })),
    },
  };
}

function renderLinearInteraction(request: Interaction): string {
  const body = renderTextInteraction(request.request);
  return request.request.allowFreeform === true
    ? `${body}\n\nYou can also reply with a custom answer.`
    : body;
}
