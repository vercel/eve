import type { ToolResultPart } from "ai";

import { utf8ByteLength } from "#shared/bytes.js";
import type { ToolModelOutput } from "#tools/model-output.js";

export const DEFAULT_TOOL_OUTPUT_MAX_BYTES = 48_000;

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

function truncateTextHeadTail(text: string, maxBytes: number): string {
  if (text.length * 4 <= maxBytes) return text;
  const totalBytes = utf8ByteLength(text);
  if (totalBytes <= maxBytes) return text;

  const fullNoticeBytes = utf8ByteLength(formatTruncationNotice(totalBytes, totalBytes, maxBytes));
  if (fullNoticeBytes <= maxBytes) {
    const available = maxBytes - fullNoticeBytes;
    const head = takeUtf8Slice(text, Math.ceil(available / 2));
    const tail = takeUtf8Slice(text, available - head.bytes, true);
    return `${head.text}${formatTruncationNotice(totalBytes - head.bytes - tail.bytes, totalBytes, maxBytes)}${tail.text}`;
  }
  const shortBytes = utf8ByteLength(SHORT_TRUNCATION_NOTICE);
  if (shortBytes <= maxBytes) {
    const available = maxBytes - shortBytes;
    const head = takeUtf8Slice(text, Math.ceil(available / 2));
    const tail = takeUtf8Slice(text, available - head.bytes, true);
    return `${head.text}${SHORT_TRUNCATION_NOTICE}${tail.text}`;
  }
  return takeUtf8Slice(SHORT_TRUNCATION_NOTICE, maxBytes).text;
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
  let totalTextBytes = 0;
  for (const part of parts) {
    if (isTextPartLike(part)) totalTextBytes += utf8ByteLength(part.text);
  }
  if (totalTextBytes <= maxBytes) return parts;

  let remaining = maxBytes;
  const result: TPart[] = [];
  for (const part of parts) {
    if (!isTextPartLike(part)) {
      result.push(part);
      continue;
    }
    if (remaining <= 0) continue;
    const partBytes = utf8ByteLength(part.text);
    if (partBytes <= remaining) {
      remaining -= partBytes;
      result.push(part);
    } else {
      result.push({ ...part, text: truncateTextHeadTail(part.text, remaining) });
      remaining = 0;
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
