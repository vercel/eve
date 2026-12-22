import { PROGRAM_MAX_RESULT_TOKENS } from "#execution/code-mode/limits.js";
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

const utf8CharBytes = (cp: number) => (cp <= 0x7f ? 1 : cp <= 0x7ff ? 2 : cp <= 0xffff ? 3 : 4);

function sliceByUtf8Bytes(text: string, maxBytes: number, fromEnd: boolean): string {
  if (Buffer.byteLength(text) <= maxBytes) return text;
  let bytes = 0;
  let index = fromEnd ? text.length : 0;
  if (fromEnd) {
    while (index > 0) {
      let start = index - 1;
      if (
        start > 0 &&
        text.charCodeAt(start) >= 0xdc00 &&
        text.charCodeAt(start) <= 0xdfff &&
        text.charCodeAt(start - 1) >= 0xd800 &&
        text.charCodeAt(start - 1) <= 0xdbff
      ) {
        start -= 1;
      }
      const charBytes = utf8CharBytes(text.codePointAt(start)!);
      if (bytes + charBytes > maxBytes) break;
      bytes += charBytes;
      index = start;
    }
    return text.slice(index);
  }
  while (index < text.length) {
    const cp = text.codePointAt(index)!;
    const charBytes = utf8CharBytes(cp);
    if (bytes + charBytes > maxBytes) break;
    bytes += charBytes;
    index += cp > 0xffff ? 2 : 1;
  }
  return text.slice(0, index);
}

export function truncateProgramModelOutput(output: JsonValue): ToolModelOutput {
  const text = typeof output === "string" ? output : JSON.stringify(output ?? null);
  const budgetBytes = PROGRAM_MAX_RESULT_TOKENS * 4;
  if (Buffer.byteLength(text) <= budgetBytes) return defaultToolModelOutput(output);
  const head = sliceByUtf8Bytes(text, Math.floor(budgetBytes * 0.75), false);
  const tail = sliceByUtf8Bytes(text, Math.floor(budgetBytes * 0.25), true);
  const dropped = text.length - head.length - tail.length;
  return dropped <= 0
    ? defaultToolModelOutput(output)
    : {
        type: "text",
        value: `${head}\n… (${String(dropped)} characters left out: the program's result is over ${String(PROGRAM_MAX_RESULT_TOKENS)} tokens. Return only what you need.) …\n${tail}`,
      };
}
