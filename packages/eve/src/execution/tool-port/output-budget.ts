import type { ToolResultPart } from "ai";

import { utf8ByteLength } from "#shared/bytes.js";
import type { ToolModelOutput } from "#tools/model-output.js";

export const DEFAULT_TOOL_OUTPUT_MAX_BYTES = 100_000;

const SHORT_TRUNCATION_NOTICE = "[truncated]";

export type BoundableToolOutput = ToolModelOutput | ToolResultPart["output"];

export function validateToolOutputMaxBytes(maxBytes: number | undefined): number {
  if (maxBytes === undefined) return DEFAULT_TOOL_OUTPUT_MAX_BYTES;
  if (maxBytes === Number.POSITIVE_INFINITY) return Number.POSITIVE_INFINITY;
  if (typeof maxBytes !== "number" || !Number.isInteger(maxBytes) || maxBytes <= 0) {
    throw new RangeError(
      `Tool output budget maxBytes must be a positive integer or Infinity; received ${String(maxBytes)}.`,
    );
  }
  return maxBytes;
}

function utf8CodePointBytes(
  text: string,
  index: number,
  reverse: boolean,
): { readonly bytes: number; readonly step: number } {
  const code = text.charCodeAt(index);
  if (code < 0x80) return { bytes: 1, step: 1 };
  if (code < 0x800) return { bytes: 2, step: 1 };
  const isPair = reverse
    ? code >= 0xdc00 &&
      code <= 0xdfff &&
      index >= 1 &&
      text.charCodeAt(index - 1) >= 0xd800 &&
      text.charCodeAt(index - 1) <= 0xdbff
    : code >= 0xd800 &&
      code <= 0xdbff &&
      index + 1 < text.length &&
      text.charCodeAt(index + 1) >= 0xdc00 &&
      text.charCodeAt(index + 1) <= 0xdfff;
  return isPair ? { bytes: 4, step: 2 } : { bytes: 3, step: 1 };
}

function takeUtf8Slice(
  text: string,
  maxBytes: number,
  reverse = false,
): { readonly bytes: number; readonly text: string } {
  if (maxBytes <= 0 || text.length === 0) return { bytes: 0, text: "" };
  let bytes = 0;
  let index = reverse ? text.length : 0;
  while (reverse ? index > 0 : index < text.length) {
    const { bytes: charBytes, step } = utf8CodePointBytes(
      text,
      reverse ? index - 1 : index,
      reverse,
    );
    if (bytes + charBytes > maxBytes) break;
    bytes += charBytes;
    index += reverse ? -step : step;
  }
  return { bytes, text: reverse ? text.slice(index) : text.slice(0, index) };
}

function formatTruncationNotice(
  omittedBytes: number,
  totalBytes: number,
  maxBytes: number,
): string {
  return `\n... [truncated] (${omittedBytes} of ${totalBytes} bytes omitted; budget ${maxBytes} bytes) ...\n`;
}

function planTruncation(
  totalBytes: number,
  maxBytes: number,
): {
  readonly buildNotice: (omittedBytes: number) => string;
  readonly headBudget: number;
  readonly tailBudget: number;
} {
  const fullNoticeBytes = utf8ByteLength(formatTruncationNotice(totalBytes, totalBytes, maxBytes));
  if (fullNoticeBytes <= maxBytes) {
    const available = maxBytes - fullNoticeBytes;
    const headBudget = Math.ceil(available / 2);
    return {
      buildNotice: (omittedBytes) => formatTruncationNotice(omittedBytes, totalBytes, maxBytes),
      headBudget,
      tailBudget: available - headBudget,
    };
  }
  const shortBytes = utf8ByteLength(SHORT_TRUNCATION_NOTICE);
  if (shortBytes <= maxBytes) {
    const available = maxBytes - shortBytes;
    const headBudget = Math.ceil(available / 2);
    return {
      buildNotice: () => SHORT_TRUNCATION_NOTICE,
      headBudget,
      tailBudget: available - headBudget,
    };
  }
  const minimal = takeUtf8Slice(SHORT_TRUNCATION_NOTICE, maxBytes).text;
  return { buildNotice: () => minimal, headBudget: 0, tailBudget: 0 };
}

function truncateTextHeadTail(text: string, maxBytes: number): string {
  if (text.length * 4 <= maxBytes) return text;
  const totalBytes = utf8ByteLength(text);
  if (totalBytes <= maxBytes) return text;
  const { buildNotice, headBudget, tailBudget } = planTruncation(totalBytes, maxBytes);
  const head = takeUtf8Slice(text, headBudget);
  const tail = takeUtf8Slice(text, tailBudget, true);
  return `${head.text}${buildNotice(totalBytes - head.bytes - tail.bytes)}${tail.text}`;
}

function safeJsonStringify(value: unknown): string {
  try {
    return JSON.stringify(value) ?? "null";
  } catch {
    return String(value);
  }
}

function isTextPartLike(part: unknown): part is { readonly text: string; readonly type: "text" } {
  return (
    typeof part === "object" &&
    part !== null &&
    (part as { readonly type?: unknown }).type === "text" &&
    typeof (part as { readonly text?: unknown }).text === "string"
  );
}

function boundContentParts<TPart>(parts: readonly TPart[], maxBytes: number): readonly TPart[] {
  const textParts: { readonly bytes: number; readonly index: number; readonly text: string }[] = [];
  let totalTextBytes = 0;
  for (let i = 0; i < parts.length; i += 1) {
    const part = parts[i];
    if (!isTextPartLike(part)) continue;
    const bytes = utf8ByteLength(part.text);
    textParts.push({ bytes, index: i, text: part.text });
    totalTextBytes += bytes;
  }
  if (totalTextBytes <= maxBytes || textParts.length === 0) return parts;

  const { buildNotice, headBudget, tailBudget } = planTruncation(totalTextBytes, maxBytes);
  let headPos = 0;
  let headSlice = "";
  let headBytes = 0;
  for (let j = 0; j < textParts.length; j += 1) {
    const entry = textParts[j]!;
    if (headBytes + entry.bytes <= headBudget) {
      headBytes += entry.bytes;
      continue;
    }
    headPos = j;
    const cut = takeUtf8Slice(entry.text, headBudget - headBytes);
    headSlice = cut.text;
    headBytes += cut.bytes;
    break;
  }

  let tailPos = textParts.length - 1;
  let tailSlice = "";
  let tailBytes = 0;
  for (let j = textParts.length - 1; j >= 0; j -= 1) {
    const entry = textParts[j]!;
    if (tailBytes + entry.bytes <= tailBudget) {
      tailBytes += entry.bytes;
      continue;
    }
    tailPos = j;
    const cut = takeUtf8Slice(entry.text, tailBudget - tailBytes, true);
    tailSlice = cut.text;
    tailBytes += cut.bytes;
    break;
  }

  const notice = buildNotice(totalTextBytes - headBytes - tailBytes);
  const posByIndex = new Map(textParts.map((entry, pos) => [entry.index, pos]));
  const result: TPart[] = [];
  for (let i = 0; i < parts.length; i += 1) {
    const part = parts[i]!;
    const pos = posByIndex.get(i);
    if (pos === undefined || pos < headPos || pos > tailPos) {
      result.push(part);
    } else if (pos === headPos && pos === tailPos) {
      result.push({ ...part, text: `${headSlice}${notice}${tailSlice}` });
    } else if (pos === headPos) {
      result.push({ ...part, text: `${headSlice}${notice}` });
    } else if (pos === tailPos && tailSlice.length > 0) {
      result.push({ ...part, text: tailSlice });
    }
  }
  return result;
}

export function boundToolModelOutput(output: ToolModelOutput, maxBytes?: number): ToolModelOutput;
export function boundToolModelOutput(
  output: ToolResultPart["output"],
  maxBytes?: number,
): ToolResultPart["output"];
export function boundToolModelOutput(
  output: BoundableToolOutput,
  maxBytes: number = DEFAULT_TOOL_OUTPUT_MAX_BYTES,
): BoundableToolOutput {
  const limit = validateToolOutputMaxBytes(maxBytes);
  if (limit === Number.POSITIVE_INFINITY) return output;
  switch (output.type) {
    case "text":
    case "error-text": {
      const bounded = truncateTextHeadTail(output.value, limit);
      return bounded === output.value ? output : { type: output.type, value: bounded };
    }
    case "json":
    case "error-json": {
      const serialized = safeJsonStringify(output.value);
      if (utf8ByteLength(serialized) <= limit) return output;
      return {
        type: output.type === "error-json" ? "error-text" : "text",
        value: truncateTextHeadTail(serialized, limit),
      };
    }
    case "content": {
      const parts: readonly unknown[] = output.value;
      const bounded = boundContentParts(parts, limit);
      return bounded === parts ? output : ({ ...output, value: bounded } as BoundableToolOutput);
    }
    case "execution-denied":
      return output;
  }
}
