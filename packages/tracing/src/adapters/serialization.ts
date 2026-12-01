import type { ContentSerializer, InputMessagesContent } from "../core/types.js";

/** Content attributes are capped so a giant payload cannot bloat a span segment. */
export const CONTENT_ATTRIBUTE_LIMIT = 250 * 1024;

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const MARKER = "... [truncated]";
const ELLIPSIS_MARKER = "… [truncated]";

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const stringify = (value: unknown): string | undefined => {
  try {
    return JSON.stringify(value);
  } catch {
    return undefined;
  }
};

const semanticJson = (value: unknown): string | undefined => {
  const json = stringify(value);
  return json !== undefined && json.length <= CONTENT_ATTRIBUTE_LIMIT ? json : undefined;
};

/** Returns the UTF-8 byte length of `text`. */
export const telemetryByteLength = (text: string): number => encoder.encode(text).length;

/** Truncates `text` to at most `maxBytes` UTF-8 bytes without splitting a character, ending it with a `... [truncated]` marker when it is cut. */
export function truncateTelemetryText(text: string, maxBytes: number): string {
  const prefix = text.slice(0, maxBytes + 1);
  const bytes = encoder.encode(prefix);
  if (prefix.length === text.length && bytes.length <= maxBytes) return text;
  const marker = MARKER.slice(0, maxBytes);
  let end = Math.max(0, maxBytes - marker.length);
  while (end > 0 && (bytes[end]! & 0xc0) === 0x80) end -= 1;
  return decoder.decode(bytes.subarray(0, end)) + marker;
}

/** Returns `value` when it is a non-empty string of at most 1024 characters and 1024 UTF-8 bytes, and `undefined` otherwise, so an identifier is safe to record on a span. */
export const boundedPrincipalId = (value: unknown): string | undefined =>
  typeof value === "string" &&
  value.length > 0 &&
  value.length <= 1024 &&
  telemetryByteLength(value) <= 1024
    ? value
    : undefined;

export function boundedTraceError(value: Error): Error {
  const error = new Error(truncateTelemetryText(value.message, 4096));
  error.name = truncateTelemetryText(value.name, 128);
  error.stack = value.stack === undefined ? undefined : truncateTelemetryText(value.stack, 8192);
  return error;
}

export const textContentAttribute = (text: string): string | undefined =>
  text.length === 0
    ? undefined
    : text.length <= CONTENT_ATTRIBUTE_LIMIT
      ? text
      : `${text.slice(0, CONTENT_ATTRIBUTE_LIMIT)}${ELLIPSIS_MARKER}`;

/** Serializes one payload value as capped JSON. */
export function contentAttribute(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  const json = stringify(value);
  return json === undefined ? undefined : textContentAttribute(json);
}

export function fitBinarySearch(
  high: number,
  build: (length: number) => string | undefined,
): string | undefined {
  let best: string | undefined;
  let low = 1;
  while (low <= high) {
    const mid = Math.floor((low + high) / 2);
    const probe = build(mid);
    if (probe !== undefined) {
      best = probe;
      low = mid + 1;
    } else {
      high = mid - 1;
    }
  }
  return best;
}

function fitSemanticText(
  text: string,
  wrap: (content: string) => unknown,
  alwaysMark = false,
): string | undefined {
  if (!alwaysMark && text.length <= CONTENT_ATTRIBUTE_LIMIT) {
    const full = semanticJson(wrap(text));
    if (full !== undefined) return full;
  }
  return (
    fitBinarySearch(Math.min(text.length, CONTENT_ATTRIBUTE_LIMIT), (len) =>
      semanticJson(wrap(`${text.slice(0, len)}${ELLIPSIS_MARKER}`)),
    ) ?? semanticJson(wrap(ELLIPSIS_MARKER))
  );
}

export function semanticMessageText(parts: unknown, limit = CONTENT_ATTRIBUTE_LIMIT): string {
  if (!Array.isArray(parts)) return "";
  let text = "";
  for (const part of parts) {
    if (!isRecord(part) || part.type !== "text" || typeof part.content !== "string") continue;
    const sep = text.length === 0 ? "" : "\n";
    const remaining = limit + 1 - text.length - sep.length;
    if (remaining <= 0) break;
    text += sep + part.content.slice(0, remaining);
  }
  return text;
}

function semanticPart(value: unknown): Record<string, unknown> | undefined {
  if (!isRecord(value) || typeof value.type !== "string") return undefined;
  const id =
    typeof value.toolCallId === "string"
      ? value.toolCallId
      : typeof value.callId === "string"
        ? value.callId
        : null;
  switch (value.type) {
    case "text":
    case "reasoning": {
      const content = typeof value.text === "string" ? value.text : value.content;
      return typeof content === "string" ? { content, type: value.type } : undefined;
    }
    case "tool-call":
      return { arguments: value.input, id, name: value.toolName, type: "tool_call" };
    case "tool-result": {
      const out = value.output;
      const response =
        isRecord(out) &&
        (out.type === "text" ||
          out.type === "error-text" ||
          out.type === "json" ||
          out.type === "error-json") &&
        "value" in out
          ? out.value
          : isRecord(out) && out.type === "execution-denied"
            ? { denied: true, reason: out.reason }
            : out;
      return { id, response, type: "tool_call_response" };
    }
    case "tool-error":
      return {
        id,
        response: value.error instanceof Error ? value.error.message : value.error,
        type: "tool_call_response",
      };
    default:
      return { type: value.type };
  }
}

const semanticParts = (content: unknown): Record<string, unknown>[] =>
  typeof content === "string"
    ? [{ content, type: "text" }]
    : Array.isArray(content)
      ? content.flatMap((part) => {
          const formatted = semanticPart(part);
          return formatted === undefined ? [] : [formatted];
        })
      : [];

export function genAiInputMessagesAttribute(
  messages: unknown,
  messageKind?: (value: unknown) => string | undefined,
): InputMessagesContent | undefined {
  if (!Array.isArray(messages)) return undefined;
  const formatted = messages.flatMap((msg) => {
    if (!isRecord(msg) || msg.role === "system" || typeof msg.role !== "string") return [];
    const parts = semanticParts(msg.content);
    if (parts.length === 0) return [];
    const kind = msg.role === "user" ? messageKind?.(msg.kind) : undefined;
    return [kind === undefined ? { parts, role: msg.role } : { kind, parts, role: msg.role }];
  });
  let low = 0;
  let high = formatted.length;
  while (low < high) {
    const mid = Math.floor((low + high) / 2);
    if (semanticJson(formatted.slice(mid)) !== undefined) high = mid;
    else low = mid + 1;
  }
  if (low < formatted.length) {
    const json = semanticJson(formatted.slice(low));
    if (json !== undefined) return { json, omitted: low };
  }
  const last = formatted.at(-1);
  if (last !== undefined && typeof last.role === "string") {
    const base =
      typeof last.kind === "string" ? { kind: last.kind, role: last.role } : { role: last.role };
    const newest = fitSemanticText(
      semanticMessageText(last.parts),
      (content) => [{ ...base, parts: [{ content, type: "text" }] }],
      true,
    );
    if (newest !== undefined) return { json: newest, omitted: formatted.length - 1 };
  }
  return { json: "[]", omitted: formatted.length };
}

export function genAiSystemInstructionsAttribute(instructions: unknown): string | undefined {
  let text: string | undefined;
  if (typeof instructions === "string") {
    text = instructions.length === 0 ? undefined : instructions;
  } else if (isRecord(instructions) || Array.isArray(instructions)) {
    const texts: string[] = [];
    for (const msg of Array.isArray(instructions) ? instructions : [instructions]) {
      if (!isRecord(msg)) continue;
      if (typeof msg.content === "string") texts.push(msg.content);
      else if (Array.isArray(msg.content))
        for (const p of msg.content)
          if (isRecord(p) && p.type === "text" && typeof p.text === "string") texts.push(p.text);
    }
    const joined = texts.join("\n\n").trim();
    text = joined.length === 0 ? undefined : joined;
  }
  return text === undefined
    ? undefined
    : fitSemanticText(text, (content) => [{ content, type: "text" }]);
}

export function genAiOutputMessagesAttribute(
  content: readonly unknown[],
  finishReason: string,
): string | undefined {
  const parts = semanticParts(content);
  const reason = finishReason === "tool-calls" ? "tool_call" : finishReason;
  const wrap = (messageParts: unknown) => [
    { finish_reason: reason, parts: messageParts, role: "assistant" },
  ];
  return (
    semanticJson(wrap(parts)) ??
    fitSemanticText(
      semanticMessageText(parts),
      (text) => wrap([{ content: text, type: "text" }]),
      true,
    )
  );
}

export const genAiMemoryRecordsAttribute = (records: readonly unknown[]): string | undefined =>
  semanticJson(records);

export function toolResultsContentAttribute(
  results: readonly Record<string, unknown>[],
): string | undefined {
  if (results.length === 0) return undefined;
  const full = stringify(results);
  if (full !== undefined && full.length <= CONTENT_ATTRIBUTE_LIMIT) return full;
  for (let cap = CONTENT_ATTRIBUTE_LIMIT; cap >= 0; cap = cap >= 256 ? Math.floor(cap / 2) : -1) {
    const json = stringify(
      results.map((entry) => {
        const out: Record<string, unknown> = { toolName: entry.toolName };
        for (const key of ["input", "output", "error"]) {
          if (!(key in entry)) continue;
          const v = entry[key];
          const text = typeof v === "string" ? v : (stringify(v) ?? "");
          out[key] = text.length <= cap ? text : `${text.slice(0, cap)}${ELLIPSIS_MARKER}`;
        }
        return out;
      }),
    );
    if (json !== undefined && json.length <= CONTENT_ATTRIBUTE_LIMIT) return json;
  }
  return undefined;
}

export function genAiToolDefinitionsAttribute(tools: unknown): string | undefined {
  if (!Array.isArray(tools)) return undefined;
  const defs = tools.flatMap((t): Record<string, unknown>[] => {
    if (!isRecord(t) || typeof t.name !== "string") return [];
    const def: Record<string, unknown> = { name: t.name };
    if (typeof t.description === "string") def.description = t.description;
    if (t.inputSchema !== undefined) def.parameters = t.inputSchema;
    return [def];
  });
  if (defs.length === 0) return undefined;
  const out: string[] = [];
  let len = 2;
  for (const def of defs) {
    const json = stringify(def);
    if (json === undefined) break;
    const next = len + (out.length === 0 ? 0 : 1) + json.length;
    if (next > CONTENT_ATTRIBUTE_LIMIT) break;
    out.push(json);
    len = next;
  }
  return `[${out.join(",")}]`;
}

export const aiSdkContentSerializer: ContentSerializer = {
  json: contentAttribute,
  text: textContentAttribute,
  inputMessages: (messages) =>
    genAiInputMessagesAttribute(messages, (v) => (typeof v === "string" ? v : undefined)),
  instructions: genAiSystemInstructionsAttribute,
  toolDefinitions: genAiToolDefinitionsAttribute,
  outputMessages: genAiOutputMessagesAttribute,
  toolResults: toolResultsContentAttribute,
};
