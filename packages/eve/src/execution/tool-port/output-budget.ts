import type { ToolResultPart } from "ai";

import { utf8ByteLength } from "#shared/bytes.js";
import type { EveModelMessage, EvePart, EveToolResultPart } from "#shared/eve-message.js";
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

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff;
}

function takePrefixByUtf8Bytes(
  text: string,
  maxBytes: number,
): { readonly bytes: number; readonly text: string } {
  if (maxBytes <= 0 || text.length === 0) return { bytes: 0, text: "" };
  let bytes = 0;
  let index = 0;
  while (index < text.length) {
    const code = text.charCodeAt(index);
    let step = 1;
    let charBytes: number;
    if (code < 0x80) {
      charBytes = 1;
    } else if (code < 0x800) {
      charBytes = 2;
    } else if (
      isHighSurrogate(code) &&
      index + 1 < text.length &&
      isLowSurrogate(text.charCodeAt(index + 1))
    ) {
      step = 2;
      charBytes = 4;
    } else {
      charBytes = 3;
    }
    if (bytes + charBytes > maxBytes) break;
    bytes += charBytes;
    index += step;
  }
  return { bytes, text: text.slice(0, index) };
}

function takeSuffixByUtf8Bytes(
  text: string,
  maxBytes: number,
): { readonly bytes: number; readonly text: string } {
  if (maxBytes <= 0 || text.length === 0) return { bytes: 0, text: "" };
  let bytes = 0;
  let index = text.length;
  while (index > 0) {
    const code = text.charCodeAt(index - 1);
    let step = 1;
    let charBytes: number;
    if (code < 0x80) {
      charBytes = 1;
    } else if (code < 0x800) {
      charBytes = 2;
    } else if (isLowSurrogate(code) && index >= 2 && isHighSurrogate(text.charCodeAt(index - 2))) {
      step = 2;
      charBytes = 4;
    } else {
      charBytes = 3;
    }
    if (bytes + charBytes > maxBytes) break;
    bytes += charBytes;
    index -= step;
  }
  return { bytes, text: text.slice(index) };
}

function formatTruncationNotice(
  omittedBytes: number,
  totalBytes: number,
  maxBytes: number,
): string {
  return `\n... [truncated] (${omittedBytes} of ${totalBytes} bytes omitted; budget ${maxBytes} bytes) ...\n`;
}

function planTruncationBudget(
  totalBytes: number,
  maxBytes: number,
): {
  readonly buildNotice: (omittedBytes: number) => string;
  readonly headBudget: number;
  readonly tailBudget: number;
} {
  const maxFullNotice = formatTruncationNotice(totalBytes, totalBytes, maxBytes);
  const fullNoticeBytes = utf8ByteLength(maxFullNotice);
  if (fullNoticeBytes <= maxBytes) {
    const available = maxBytes - fullNoticeBytes;
    const headBudget = Math.ceil(available / 2);
    return {
      buildNotice: (omittedBytes) => formatTruncationNotice(omittedBytes, totalBytes, maxBytes),
      headBudget,
      tailBudget: available - headBudget,
    };
  }
  const shortNoticeBytes = utf8ByteLength(SHORT_TRUNCATION_NOTICE);
  if (shortNoticeBytes <= maxBytes) {
    const available = maxBytes - shortNoticeBytes;
    const headBudget = Math.ceil(available / 2);
    return {
      buildNotice: () => SHORT_TRUNCATION_NOTICE,
      headBudget,
      tailBudget: available - headBudget,
    };
  }
  const minimalNotice = takePrefixByUtf8Bytes(SHORT_TRUNCATION_NOTICE, maxBytes).text;
  return {
    buildNotice: () => minimalNotice,
    headBudget: 0,
    tailBudget: 0,
  };
}

function truncateTextHeadTail(text: string, maxBytes: number): string {
  if (text.length * 4 <= maxBytes) return text;
  const totalBytes = utf8ByteLength(text);
  if (totalBytes <= maxBytes) return text;
  const { buildNotice, headBudget, tailBudget } = planTruncationBudget(totalBytes, maxBytes);
  const head = takePrefixByUtf8Bytes(text, headBudget);
  const tail = takeSuffixByUtf8Bytes(text, tailBudget);
  const omittedBytes = totalBytes - head.bytes - tail.bytes;
  return `${head.text}${buildNotice(omittedBytes)}${tail.text}`;
}

function safeJsonStringify(value: unknown): string {
  try {
    return JSON.stringify(value) ?? "null";
  } catch {
    return String(value);
  }
}

interface TextPartLike {
  readonly text: string;
  readonly type: "text";
}

function isTextPartLike(part: unknown): part is TextPartLike {
  return (
    typeof part === "object" &&
    part !== null &&
    (part as { readonly type?: unknown }).type === "text" &&
    typeof (part as { readonly text?: unknown }).text === "string"
  );
}

function boundContentParts<TPart>(parts: readonly TPart[], maxBytes: number): readonly TPart[] {
  const textIndices: number[] = [];
  const textByteLengths: number[] = [];
  let totalTextBytes = 0;

  for (let i = 0; i < parts.length; i += 1) {
    const part = parts[i];
    if (!isTextPartLike(part)) continue;
    const bytes = utf8ByteLength(part.text);
    textIndices.push(i);
    textByteLengths.push(bytes);
    totalTextBytes += bytes;
  }

  if (totalTextBytes <= maxBytes || textIndices.length === 0) return parts;

  const { buildNotice, headBudget, tailBudget } = planTruncationBudget(totalTextBytes, maxBytes);

  let headUsed = 0;
  let headPos = 0;
  let headPrefix = "";
  let totalHeadBytes = 0;
  for (let j = 0; j < textIndices.length; j += 1) {
    const bytes = textByteLengths[j]!;
    if (headUsed + bytes <= headBudget) {
      headUsed += bytes;
      totalHeadBytes += bytes;
      continue;
    }
    headPos = j;
    const part = parts[textIndices[j]!] as TextPartLike;
    const prefix = takePrefixByUtf8Bytes(part.text, headBudget - headUsed);
    headPrefix = prefix.text;
    totalHeadBytes += prefix.bytes;
    break;
  }

  let tailUsed = 0;
  let tailPos = textIndices.length - 1;
  let tailSuffix = "";
  let totalTailBytes = 0;
  for (let j = textIndices.length - 1; j >= 0; j -= 1) {
    const bytes = textByteLengths[j]!;
    if (tailUsed + bytes <= tailBudget) {
      tailUsed += bytes;
      totalTailBytes += bytes;
      continue;
    }
    tailPos = j;
    const part = parts[textIndices[j]!] as TextPartLike;
    const suffix = takeSuffixByUtf8Bytes(part.text, tailBudget - tailUsed);
    tailSuffix = suffix.text;
    totalTailBytes += suffix.bytes;
    break;
  }

  const notice = buildNotice(totalTextBytes - totalHeadBytes - totalTailBytes);
  const textPositionByIndex = new Map<number, number>();
  for (let j = 0; j < textIndices.length; j += 1) {
    textPositionByIndex.set(textIndices[j]!, j);
  }

  const result: TPart[] = [];
  for (let i = 0; i < parts.length; i += 1) {
    const part = parts[i]!;
    const pos = textPositionByIndex.get(i);
    if (pos === undefined) {
      result.push(part);
      continue;
    }
    if (pos < headPos || pos > tailPos) {
      result.push(part);
      continue;
    }
    if (pos === headPos && pos === tailPos) {
      result.push({ ...part, text: `${headPrefix}${notice}${tailSuffix}` });
      continue;
    }
    if (pos === headPos) {
      result.push({ ...part, text: `${headPrefix}${notice}` });
      continue;
    }
    if (pos === tailPos && tailSuffix.length > 0) {
      result.push({ ...part, text: tailSuffix });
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

function boundEveToolResultPart(part: EveToolResultPart, maxBytes: number): EveToolResultPart {
  if (part.outputKind === "execution-denied") return part;
  if (part.outputKind === "content" && Array.isArray(part.output)) {
    const bounded = boundContentParts(part.output as readonly EvePart[], maxBytes);
    return bounded === part.output ? part : { ...part, output: bounded };
  }
  const asText =
    part.outputKind === "text" || (part.outputKind !== "json" && typeof part.output === "string");
  if (asText) {
    const text = typeof part.output === "string" ? part.output : String(part.output);
    const bounded = truncateTextHeadTail(text, maxBytes);
    return bounded === text && typeof part.output === "string"
      ? part
      : { ...part, output: bounded };
  }
  const serialized = safeJsonStringify(part.output);
  if (utf8ByteLength(serialized) <= maxBytes) return part;
  const { outputKind: _outputKind, ...rest } = part;
  return { ...rest, output: truncateTextHeadTail(serialized, maxBytes) };
}

export function boundToolHistoryMessages(
  messages: readonly EveModelMessage[],
  maxBytes: number = DEFAULT_TOOL_OUTPUT_MAX_BYTES,
): readonly EveModelMessage[] {
  const limit = validateToolOutputMaxBytes(maxBytes);
  if (limit === Number.POSITIVE_INFINITY) return messages;
  let changed = false;
  const nextMessages = messages.map((message) => {
    if (message.role !== "tool") return message;
    let messageChanged = false;
    const nextContent = message.content.map((part) => {
      if (part.type !== "tool-result") return part;
      const bounded = boundEveToolResultPart(part, limit);
      if (bounded === part) return part;
      messageChanged = true;
      return bounded;
    });
    if (!messageChanged) return message;
    changed = true;
    return { ...message, content: nextContent };
  });
  return changed ? nextMessages : messages;
}
