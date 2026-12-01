import type { RequestSettlement } from "#channel/interaction-prompts.js";
import type { InteractionOption } from "#protocol/session-events/families/interaction.js";

type PromptOption = Pick<InteractionOption, "id" | "label">;
const isDecided = (r: RequestSettlement) => r.outcome === "accepted" || r.outcome === "declined";

export function resolvedPromptAnswer(
  resolution: RequestSettlement,
  options: readonly PromptOption[] = [],
): string | undefined {
  if (!isDecided(resolution)) return "No longer needed";
  if (resolution.kind === "approval")
    return resolution.outcome === "accepted" ? "Approved" : "Cancelled";
  const { answer } = resolution;
  return options.find((o) => o.id === answer?.optionId)?.label ?? answer?.text;
}

export function resolvedPromptLabel(
  resolution: RequestSettlement,
  options: readonly PromptOption[] = [],
  by?: string,
): string {
  const answer = resolvedPromptAnswer(resolution, options);
  const named = by && isDecided(resolution) ? ` by ${by}` : "";
  if (isAnswered(resolution))
    return answer === undefined ? `Answered${named}` : `Answered${named}: ${answer}`;
  return answer === undefined ? "" : `${answer}${named}`;
}

export const responderName = (
  names: Readonly<Record<string, string>> | undefined,
  resolution: RequestSettlement,
): string | undefined => (resolution.responder?.id ? names?.[resolution.responder.id] : undefined);

export const isAnswered = (resolution: RequestSettlement): boolean =>
  resolution.kind !== "approval" && isDecided(resolution);
