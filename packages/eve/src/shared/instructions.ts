/** A single system instruction block, optionally marked with a prompt-cache breakpoint. */
export interface InstructionBlock {
  readonly text: string;
  readonly cacheControl?: true;
}

/** Accepted input shape for system instructions: a string or array of strings and {@link InstructionBlock} items. */
export type InstructionsInput = string | readonly (string | InstructionBlock)[];

export function normalizeInstructionsInput(
  input: InstructionsInput,
  label = "instructions",
): readonly InstructionBlock[] {
  if (typeof input === "string") {
    return input === "" ? [] : [{ text: input }];
  }
  if (!Array.isArray(input)) {
    throw new Error(
      `${label} must be a string or an array of strings or instruction blocks; got ${input === null ? "null" : typeof input}.`,
    );
  }
  const blocks: InstructionBlock[] = [];
  for (let i = 0; i < input.length; i += 1) {
    const entry: unknown = input[i];
    if (typeof entry === "string") {
      if (entry !== "") blocks.push({ text: entry });
      continue;
    }
    if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
      throw new Error(
        `${label}[${i}] must be a string or { text, cacheControl? } instruction block; got ${entry === null ? "null" : Array.isArray(entry) ? "array" : typeof entry}.`,
      );
    }
    const candidate = entry as { readonly text?: unknown; readonly cacheControl?: unknown };
    if (typeof candidate.text !== "string") {
      throw new Error(
        `${label}[${i}].text must be a string; got ${candidate.text === null ? "null" : typeof candidate.text}.`,
      );
    }
    if (candidate.cacheControl !== undefined && candidate.cacheControl !== true) {
      throw new Error(`${label}[${i}].cacheControl must be true when provided.`);
    }
    if (candidate.text === "") continue;
    blocks.push(
      candidate.cacheControl === true
        ? { cacheControl: true, text: candidate.text }
        : { text: candidate.text },
    );
  }
  return blocks;
}
