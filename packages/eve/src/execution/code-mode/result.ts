import { PROGRAM_MAX_RESULT_TOKENS } from "#execution/code-mode/limits.js";
import { slicePrefixByUtf8Bytes, sliceSuffixByUtf8Bytes } from "#shared/bytes.js";
import type { JsonObject, JsonValue } from "#shared/json.js";
import { defaultToolModelOutput, type ToolModelOutput } from "#tools/model-output.js";

export type ProgramOutcome =
  | { readonly result: JsonValue; readonly logs?: readonly string[] }
  | { readonly error: string; readonly logs?: readonly string[] };

export function programResult(
  outcome: ProgramOutcome,
  calls: Readonly<Record<string, number>>,
): JsonObject {
  const ended: JsonObject =
    "error" in outcome ? { error: outcome.error } : { result: outcome.result };
  return {
    ...ended,
    ...((outcome.logs?.length ?? 0) > 0 && { logs: [...outcome.logs!] }),
    calls: { ...calls },
  };
}

export function programFailure(error: string, calls: Readonly<Record<string, number>>): string {
  return (calls.completed ?? 0) > 0
    ? `${error} Calls that completed before this are not undone.`
    : error;
}

export function truncateProgramModelOutput(output: JsonValue): ToolModelOutput {
  const text = typeof output === "string" ? output : JSON.stringify(output ?? null);
  const budgetBytes = PROGRAM_MAX_RESULT_TOKENS * 4;
  if (Buffer.byteLength(text) <= budgetBytes) {
    return defaultToolModelOutput(output);
  }
  const head = slicePrefixByUtf8Bytes(text, Math.floor(budgetBytes * 0.75));
  const tail = sliceSuffixByUtf8Bytes(text, Math.floor(budgetBytes * 0.25));
  const dropped = text.length - head.length - tail.length;
  if (dropped <= 0) {
    return defaultToolModelOutput(output);
  }
  return {
    type: "text",
    value: `${head}\n… (${String(dropped)} characters left out: the program's result is over ${String(PROGRAM_MAX_RESULT_TOKENS)} tokens. Return only what you need.) …\n${tail}`,
  };
}
