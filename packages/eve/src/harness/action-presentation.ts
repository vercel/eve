import type { HarnessToolDefinition } from "#harness/execute-tool.js";
import type { RuntimeActionRequest } from "#shared/action-types.js";
import { parseJsonObject } from "#shared/json.js";
import { normalizePresentationText } from "#shared/presentation-text.js";

export interface RuntimeActionRequestProjection {
  readonly action: RuntimeActionRequest;
  readonly presentationLabel?: string;
  readonly hidden?: true;
}

export function projectToolLabel(
  definition: { readonly label?: HarnessToolDefinition["label"] } | undefined,
  phase: "start" | "delta" | "complete",
  input: unknown,
  output?: unknown,
): string | undefined {
  const labels = definition?.label;
  const project = labels === false ? undefined : labels?.[phase];
  if (project === undefined || input === undefined) return undefined;
  try {
    const label = normalizePresentationText(project(parseJsonObject(input), output));
    return label === "" ? undefined : label;
  } catch {
    return undefined;
  }
}
