import type { AgentSourceOwner } from "#shared/agent-source.js";

export interface StaticInstructionEntry {
  readonly content: string;
  readonly name: string;
  readonly owner?: AgentSourceOwner;
  readonly role: "system" | "user";
}

export function agentInstructionsOf(
  instructions: readonly StaticInstructionEntry[] | undefined,
): { readonly name: string; readonly content: string } | undefined {
  const systemInstructions = (instructions ?? []).filter(
    (entry) => entry.role === "system" && entry.content.trim().length > 0,
  );
  if (systemInstructions.length === 0) return undefined;
  const only = systemInstructions.length === 1 ? systemInstructions[0] : undefined;
  const name = only !== undefined && only.owner?.kind !== "extension" ? only.name : "instructions";
  const content = systemInstructions
    .map((entry) => entry.content)
    .join("\n\n")
    .trim();
  return { content, name };
}

export function renderInstructionsBlock(block: {
  readonly name: string;
  readonly content: string;
}): string {
  return `Instructions (${block.name})\n${block.content}`;
}
