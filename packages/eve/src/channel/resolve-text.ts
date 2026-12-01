import type {
  InteractionOption,
  InteractionRequest,
} from "#protocol/session-events/families/interaction.js";
import type { Answer } from "#shared/input.js";

interface TextResolvable {
  readonly interactionId: string;
  readonly request: Pick<InteractionRequest, "allowFreeform" | "options">;
}

export function renderTextInteraction(
  request: Pick<InteractionRequest, "options" | "prompt">,
): string {
  const lines = [request.prompt];
  if (request.options?.length) {
    lines.push(
      "",
      ...request.options.map(
        (o, i) => `${i + 1}. ${o.label}${o.description ? ` - ${o.description}` : ""}`,
      ),
    );
  }
  return lines.join("\n");
}

export function answerFromText(text: string, interaction: TextResolvable): Answer | undefined {
  const { interactionId, request } = interaction;
  const trimmed = text.trim();
  if (!trimmed) return undefined;
  const normalized = trimmed.toLowerCase();
  if (request.options?.length) {
    const matched = matchOption(normalized, request.options);
    if (matched !== undefined) return { interactionId, optionId: matched.id };
  }
  if (request.allowFreeform === true || !request.options?.length) {
    return { interactionId, text: trimmed };
  }
  return undefined;
}

function matchOption(
  normalized: string,
  options: readonly InteractionOption[],
): InteractionOption | undefined {
  const exact =
    options.find((o) => o.id.toLowerCase() === normalized) ??
    options.find((o) => o.label.toLowerCase() === normalized);
  if (exact !== undefined) return exact;
  const idx = Number(normalized);
  return Number.isInteger(idx) && idx > 0 && idx <= options.length ? options[idx - 1] : undefined;
}
