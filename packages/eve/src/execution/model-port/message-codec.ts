import type { ModelMessage } from "ai";

import { base64ToBytes, bytesToBase64 } from "#shared/bytes.js";
import type {
  EveAssistantMessage,
  EveFilePart,
  EveFileSource,
  EveMessage,
  EvePart,
  EveProviderOpaquePart,
  EveToolMessage,
  EveToolResultPart,
  EveUserMessage,
} from "#shared/eve-message.js";
import { isObject } from "#shared/guards.js";
import type { HistoryMessageKind } from "#shared/history-message.js";

const MESSAGE_OPTIONS_MARKER = "__eveMessageProviderOptions";
const ENCODED_URL_MARKER = "__eveUrl";
const ENCODED_BYTES_MARKER = "__eveBytes";
const SANDBOX_SCHEME = "eve-sandbox:";
const MAX_JSON_DEPTH = 64;
const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const ALLOWED_URL_PROTOCOLS = new Set(["http:", "https:", "data:"]);
const ALLOWED_ENCODED_URL_PROTOCOLS = new Set(["http:", "https:", "data:", SANDBOX_SCHEME]);
const LEGACY_ONLY_PART_TYPES = new Set([
  "image",
  "custom",
  "reasoning-file",
  "tool-approval-request",
  "tool-approval-response",
]);

type AiProviderOptions = NonNullable<ModelMessage["providerOptions"]>;

type RawUserMessage = Extract<ModelMessage, { readonly role: "user" }> & {
  readonly kind?: HistoryMessageKind;
  readonly metadata?: Readonly<Record<string, unknown>>;
};

export function fromAiSdkMessages(messages: readonly ModelMessage[]): EveMessage[] {
  return messages.map(fromAiSdkMessage);
}

export function toAiSdkMessages(messages: readonly EveMessage[]): ModelMessage[] {
  return messages.map(toAiSdkMessage);
}

export function isLegacyAiSdkMessage(value: unknown): value is ModelMessage {
  if (!isObject(value)) return false;
  if (value.providerOptions !== undefined) return true;
  if (!Array.isArray(value.content)) return false;
  return value.content.some((part) => {
    if (!isObject(part) || typeof part.type !== "string") return false;
    if (part.providerOptions !== undefined) return true;
    if (LEGACY_ONLY_PART_TYPES.has(part.type)) return true;
    if (part.type === "file" && part.source === undefined) return true;
    if (
      (part.type === "tool-call" || part.type === "tool-result") &&
      typeof part.toolCallId === "string" &&
      part.callId === undefined
    ) {
      return true;
    }
    return false;
  });
}

export function decodeStoredMessage(value: unknown): ModelMessage {
  if (isLegacyAiSdkMessage(value)) return value;
  return toAiSdkMessage(value as EveMessage);
}

export function fromAiSdkMessage(message: ModelMessage): EveMessage {
  const providerOptions = message.providerOptions;
  const summary = message.summary === true ? { summary: true as const } : {};
  if (message.role === "system") {
    if (providerOptions === undefined) {
      return { content: message.content, role: "system", ...summary };
    }
    return {
      content: appendMessageProviderOptions(
        [{ text: message.content, type: "text" as const }],
        providerOptions,
      ),
      role: "system",
      ...summary,
    };
  }
  if (message.role === "user") {
    const raw = message as RawUserMessage;
    const content = raw.content;
    const base = {
      ...(raw.kind !== undefined && { kind: raw.kind }),
      ...(raw.metadata !== undefined && { metadata: raw.metadata }),
      role: "user" as const,
      ...summary,
    };
    if (typeof content === "string" && providerOptions === undefined) {
      return { ...base, content };
    }
    const parts =
      typeof content === "string"
        ? [{ text: content, type: "text" as const }]
        : content.map(fromAiSdkPart);
    return {
      ...base,
      content: appendMessageProviderOptions(parts, providerOptions),
    };
  }
  if (message.role === "assistant") {
    const content = message.content;
    if (typeof content === "string" && providerOptions === undefined) {
      return { content, role: "assistant", ...summary };
    }
    const parts =
      typeof content === "string"
        ? [{ text: content, type: "text" as const }]
        : content.map(fromAiSdkPart);
    return {
      content: appendMessageProviderOptions(parts, providerOptions),
      role: "assistant",
      ...summary,
    };
  }
  const toolParts = message.content.map(fromAiSdkPart) as (
    | EveToolResultPart
    | EveProviderOpaquePart
  )[];
  return {
    content: appendMessageProviderOptions(toolParts, providerOptions) as (
      | EveToolResultPart
      | EveProviderOpaquePart
    )[],
    role: "tool",
    ...summary,
  };
}

export function toAiSdkMessage(message: EveMessage): ModelMessage {
  const summary = message.summary === true ? { summary: true } : {};
  if (message.role === "system") {
    if (typeof message.content === "string") {
      return { content: message.content, role: "system", ...summary };
    }
    const { parts, providerOptions } = splitMessageProviderOptions(message.content);
    const content = parts.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("");
    return {
      content,
      ...(providerOptions !== undefined && { providerOptions }),
      role: "system",
      ...summary,
    };
  }
  if (message.role === "user") {
    return toAiSdkUserMessage(message);
  }
  if (message.role === "assistant") {
    return toAiSdkAssistantMessage(message);
  }
  return toAiSdkToolMessage(message);
}

function toAiSdkUserMessage(message: EveUserMessage): ModelMessage {
  const extra = {
    ...(message.kind !== undefined && { kind: message.kind }),
    ...(message.metadata !== undefined && { metadata: message.metadata }),
    ...(message.summary === true && { summary: true }),
  };
  if (typeof message.content === "string") {
    return { ...extra, content: message.content, role: "user" } as ModelMessage;
  }
  const { parts, providerOptions } = splitMessageProviderOptions(message.content);
  return {
    ...extra,
    content: parts.map(toAiSdkPart),
    ...(providerOptions !== undefined && { providerOptions }),
    role: "user",
  } as ModelMessage;
}

function toAiSdkAssistantMessage(message: EveAssistantMessage): ModelMessage {
  const summary = message.summary === true ? { summary: true } : {};
  if (typeof message.content === "string") {
    return { content: message.content, role: "assistant", ...summary };
  }
  const { parts, providerOptions } = splitMessageProviderOptions(message.content);
  return {
    content: parts.map(toAiSdkPart),
    ...(providerOptions !== undefined && { providerOptions }),
    role: "assistant",
    ...summary,
  } as ModelMessage;
}

function toAiSdkToolMessage(message: EveToolMessage): ModelMessage {
  const { parts, providerOptions } = splitMessageProviderOptions(message.content);
  return {
    content: parts.map(toAiSdkPart),
    ...(providerOptions !== undefined && { providerOptions }),
    role: "tool",
    ...(message.summary === true && { summary: true }),
  } as ModelMessage;
}

function firstProviderKey(providerOptions: unknown, fallback = "unknown"): string {
  if (isObject(providerOptions)) {
    const key = Object.keys(providerOptions)[0];
    if (key !== undefined && key.length > 0) return key;
  }
  return fallback;
}

function appendMessageProviderOptions<P extends EvePart>(
  parts: readonly P[],
  providerOptions: AiProviderOptions | undefined,
): P[] {
  if (providerOptions === undefined) return [...parts];
  return [
    ...parts,
    {
      payload: {
        [MESSAGE_OPTIONS_MARKER]: true,
        providerOptions: encodeJsonSafe(providerOptions),
      },
      provider: firstProviderKey(providerOptions),
      type: "provider-opaque",
    } as P,
  ];
}

function splitMessageProviderOptions<P extends EvePart>(
  parts: readonly P[],
): { readonly parts: P[]; readonly providerOptions?: AiProviderOptions } {
  let providerOptions: AiProviderOptions | undefined;
  const kept: P[] = [];
  for (const part of parts) {
    if (
      part.type === "provider-opaque" &&
      isObject(part.payload) &&
      part.payload[MESSAGE_OPTIONS_MARKER] === true
    ) {
      providerOptions = decodeJsonSafe(part.payload.providerOptions) as AiProviderOptions;
      continue;
    }
    kept.push(part);
  }
  return { parts: kept, ...(providerOptions !== undefined && { providerOptions }) };
}

function opaquePartKind(part: Record<string, unknown>): string | undefined {
  if (part.type === "custom" && typeof part.kind === "string" && part.kind.length > 0) {
    return part.kind;
  }
  if (
    part.type === "text" &&
    isObject(part.providerOptions) &&
    isObject(part.providerOptions.anthropic) &&
    part.providerOptions.anthropic.type === "compaction"
  ) {
    return "anthropic.compaction";
  }
  return undefined;
}

function opaquePart(
  part: Record<string, unknown>,
  fallbackProvider?: string,
): EveProviderOpaquePart {
  const kind = opaquePartKind(part);
  const kindPrefix = typeof part.kind === "string" ? part.kind.split(".", 1)[0] : undefined;
  return {
    ...(kind !== undefined && { kind }),
    payload: encodeJsonSafe(part),
    provider: firstProviderKey(part.providerOptions, kindPrefix ?? fallbackProvider ?? "ai-sdk"),
    type: "provider-opaque",
  };
}

function extractAnthropicSignatureOnly(providerOptions: unknown): string | undefined {
  if (!isObject(providerOptions)) return undefined;
  const keys = Object.keys(providerOptions);
  if (keys.length !== 1 || keys[0] !== "anthropic") return undefined;
  const anthropic = providerOptions.anthropic;
  if (!isObject(anthropic)) return undefined;
  const subKeys = Object.keys(anthropic);
  if (subKeys.length !== 1 || subKeys[0] !== "signature") return undefined;
  return typeof anthropic.signature === "string" ? anthropic.signature : undefined;
}

function fromAiSdkPart(raw: unknown): EvePart {
  if (!isObject(raw)) return opaquePart({ value: raw });
  const type = raw.type;
  const hasProviderOptions = raw.providerOptions !== undefined;

  if (type === "text" && typeof raw.text === "string") {
    if (hasProviderOptions) return opaquePart(raw);
    return { text: raw.text, type: "text" };
  }

  if (type === "reasoning" && typeof raw.text === "string") {
    if (!hasProviderOptions) return { text: raw.text, type: "reasoning" };
    const signature = extractAnthropicSignatureOnly(raw.providerOptions);
    if (signature !== undefined) {
      return { signature, text: raw.text, type: "reasoning" };
    }
    return opaquePart(raw);
  }

  if (type === "image") {
    if (hasProviderOptions) return opaquePart(raw);
    const source = extractFileSource(raw.image);
    if (source === undefined) return opaquePart(raw);
    return {
      mediaType: typeof raw.mediaType === "string" ? raw.mediaType : "image/*",
      source,
      type: "file",
    };
  }

  if (type === "file") {
    if (hasProviderOptions) return opaquePart(raw);
    const source = extractFileSource(raw.data);
    if (source === undefined) return opaquePart(raw);
    return {
      ...(typeof raw.filename === "string" && { filename: raw.filename }),
      mediaType: typeof raw.mediaType === "string" ? raw.mediaType : "application/octet-stream",
      source,
      type: "file",
    };
  }

  if (
    type === "tool-call" &&
    typeof raw.toolCallId === "string" &&
    typeof raw.toolName === "string"
  ) {
    if (hasProviderOptions) return opaquePart(raw);
    return {
      callId: raw.toolCallId,
      input: raw.input,
      ...(raw.providerExecuted !== undefined && {
        providerExecuted: raw.providerExecuted === true,
      }),
      toolName: raw.toolName,
      type: "tool-call",
    };
  }

  if (
    type === "tool-result" &&
    typeof raw.toolCallId === "string" &&
    typeof raw.toolName === "string"
  ) {
    if (hasProviderOptions || (isObject(raw.output) && raw.output.providerOptions !== undefined)) {
      return opaquePart(raw);
    }
    return fromAiSdkToolResult(raw.toolCallId, raw.toolName, raw.output);
  }

  return opaquePart(raw);
}

function fromAiSdkToolResult(callId: string, toolName: string, output: unknown): EveToolResultPart {
  if (!isObject(output) || typeof output.type !== "string") {
    return { callId, output, toolName, type: "tool-result" };
  }
  switch (output.type) {
    case "text":
      return { callId, output: output.value, toolName, type: "tool-result" };
    case "json":
      return {
        callId,
        output: output.value,
        ...(typeof output.value === "string" && { outputKind: "json" as const }),
        toolName,
        type: "tool-result",
      };
    case "error-text":
      return { callId, isError: true, output: output.value, toolName, type: "tool-result" };
    case "error-json":
      return {
        callId,
        isError: true,
        output: output.value,
        ...(typeof output.value === "string" && { outputKind: "json" as const }),
        toolName,
        type: "tool-result",
      };
    case "execution-denied":
      return {
        callId,
        isError: true,
        output: typeof output.reason === "string" ? output.reason : undefined,
        outputKind: "execution-denied",
        toolName,
        type: "tool-result",
      };
    case "content": {
      const items = Array.isArray(output.value) ? output.value : [];
      return {
        callId,
        output: items.map(fromAiSdkToolContentPart),
        outputKind: "content",
        toolName,
        type: "tool-result",
      };
    }
    default:
      return { callId, output, toolName, type: "tool-result" };
  }
}

function fromAiSdkToolContentPart(raw: unknown): EvePart {
  if (!isObject(raw)) return opaquePart({ value: raw });
  if (raw.providerOptions !== undefined) return opaquePart(raw);
  switch (raw.type) {
    case "text":
      return typeof raw.text === "string" ? { text: raw.text, type: "text" } : opaquePart(raw);
    case "media":
    case "image-data":
      return typeof raw.data === "string" && typeof raw.mediaType === "string"
        ? {
            mediaType: raw.mediaType,
            source: { data: raw.data, kind: "base64" },
            type: "file",
          }
        : opaquePart(raw);
    case "file-data":
      return typeof raw.data === "string" && typeof raw.mediaType === "string"
        ? {
            ...(typeof raw.filename === "string" && { filename: raw.filename }),
            mediaType: raw.mediaType,
            source: { data: raw.data, kind: "base64" },
            type: "file",
          }
        : opaquePart(raw);
    case "image-url":
      return typeof raw.url === "string"
        ? {
            mediaType: "image/*",
            source: raw.url.startsWith(SANDBOX_SCHEME)
              ? { kind: "blob", ref: raw.url }
              : { kind: "url", url: raw.url },
            type: "file",
          }
        : opaquePart(raw);
    case "file-url":
      return typeof raw.url === "string"
        ? {
            mediaType:
              typeof raw.mediaType === "string" ? raw.mediaType : "application/octet-stream",
            source: raw.url.startsWith(SANDBOX_SCHEME)
              ? { kind: "blob", ref: raw.url }
              : { kind: "url", url: raw.url },
            type: "file",
          }
        : opaquePart(raw);
    case "image-file-id":
      return {
        mediaType: "image/*",
        source: {
          id: typeof raw.fileId === "string" ? raw.fileId : JSON.stringify(raw.fileId),
          kind: "provider",
        },
        type: "file",
      };
    case "file-id":
      return {
        mediaType: "application/octet-stream",
        source: {
          id: typeof raw.fileId === "string" ? raw.fileId : JSON.stringify(raw.fileId),
          kind: "provider",
        },
        type: "file",
      };
    default:
      return opaquePart(raw);
  }
}

function extractFileSource(raw: unknown): EveFileSource | undefined {
  if (raw instanceof URL) {
    return raw.href.startsWith(SANDBOX_SCHEME)
      ? { kind: "blob", ref: raw.href }
      : { kind: "url", url: raw.href };
  }
  if (typeof raw === "string") {
    if (raw.startsWith(SANDBOX_SCHEME)) return { kind: "blob", ref: raw };
    if (/^(?:https?|data):/i.test(raw)) return { kind: "url", url: raw };
    return { data: raw, kind: "base64" };
  }
  if (raw instanceof Uint8Array) {
    return { data: bytesToBase64(raw), kind: "base64" };
  }
  if (raw instanceof ArrayBuffer) {
    return { data: bytesToBase64(new Uint8Array(raw)), kind: "base64" };
  }
  if (ArrayBuffer.isView(raw)) {
    return {
      data: bytesToBase64(new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength)),
      kind: "base64",
    };
  }
  if (isObject(raw)) {
    if (raw.type === "url" && raw.url !== undefined && raw.originalUrl === undefined) {
      return extractFileSource(raw.url);
    }
    if (raw.type === "data" && raw.data !== undefined) {
      return extractFileSource(raw.data);
    }
    if (raw.type === "reference" && isObject(raw.reference)) {
      return { id: JSON.stringify(raw.reference), kind: "provider" };
    }
    if (raw.type === undefined && Object.values(raw).every((value) => typeof value === "string")) {
      return { id: JSON.stringify(raw), kind: "provider" };
    }
  }
  return undefined;
}

function toAiSdkPart(part: EvePart): unknown {
  switch (part.type) {
    case "text":
      return { text: part.text, type: "text" };
    case "reasoning":
      return {
        ...(part.signature !== undefined && {
          providerOptions: { anthropic: { signature: part.signature } },
        }),
        text: part.text,
        type: "reasoning",
      };
    case "file":
      return toAiSdkFilePart(part);
    case "tool-call":
      return {
        input: part.input,
        ...(part.providerExecuted !== undefined && { providerExecuted: part.providerExecuted }),
        toolCallId: part.callId,
        toolName: part.toolName,
        type: "tool-call",
      };
    case "tool-result":
      return {
        output: toAiSdkToolResultOutput(part),
        toolCallId: part.callId,
        toolName: part.toolName,
        type: "tool-result",
      };
    case "provider-opaque":
      return decodeJsonSafe(part.payload);
  }
}

function parseAllowedUrl(raw: string, allowedProtocols: ReadonlySet<string>): URL {
  const parsed = new URL(raw);
  if (!allowedProtocols.has(parsed.protocol)) {
    throw new Error(`Unsupported file URL protocol "${parsed.protocol}".`);
  }
  return parsed;
}

function toAiSdkFilePart(part: EveFilePart): Record<string, unknown> {
  const { filename, mediaType, source } = part;
  const base = {
    ...(filename !== undefined && { filename }),
    mediaType,
    type: "file",
  };
  switch (source.kind) {
    case "base64":
      return { ...base, data: source.data };
    case "url":
      return { ...base, data: parseAllowedUrl(source.url, ALLOWED_URL_PROTOCOLS) };
    case "blob":
      return { ...base, data: parseAllowedUrl(source.ref, new Set([SANDBOX_SCHEME])) };
    case "provider":
      return { ...base, data: decodeProviderId(source.id) };
  }
}

function decodeProviderId(id: string): string | Record<string, string> {
  if (id.startsWith("{")) {
    try {
      const parsed = JSON.parse(id) as unknown;
      if (isObject(parsed)) {
        const clean: Record<string, string> = {};
        for (const [key, value] of Object.entries(parsed)) {
          if (FORBIDDEN_KEYS.has(key) || typeof value !== "string") return id;
          clean[key] = value;
        }
        return clean;
      }
    } catch {
      return id;
    }
  }
  return id;
}

function toAiSdkToolResultOutput(part: EveToolResultPart): Record<string, unknown> {
  const { output, outputKind } = part;
  const isError = part.isError === true;
  if (outputKind === "execution-denied") {
    return {
      ...(typeof output === "string" && { reason: output }),
      type: "execution-denied",
    };
  }
  if (outputKind === "content" && Array.isArray(output)) {
    return {
      type: "content",
      value: (output as readonly EvePart[]).map(toAiSdkToolContentPart),
    };
  }
  if (outputKind === "json") {
    return { type: isError ? "error-json" : "json", value: output };
  }
  if (outputKind === "text") {
    return { type: isError ? "error-text" : "text", value: String(output) };
  }
  if (isError) {
    return typeof output === "string"
      ? { type: "error-text", value: output }
      : { type: "error-json", value: output };
  }
  return typeof output === "string"
    ? { type: "text", value: output }
    : { type: "json", value: output };
}

function toAiSdkToolContentPart(part: EvePart): unknown {
  switch (part.type) {
    case "text":
      return { text: part.text, type: "text" };
    case "file": {
      const isImage = part.mediaType.toLowerCase().startsWith("image/");
      const fileUrlMediaType =
        part.mediaType !== "application/octet-stream" ? { mediaType: part.mediaType } : {};
      switch (part.source.kind) {
        case "base64":
          return isImage && part.filename === undefined
            ? { data: part.source.data, mediaType: part.mediaType, type: "image-data" }
            : {
                data: part.source.data,
                ...(part.filename !== undefined && { filename: part.filename }),
                mediaType: part.mediaType,
                type: "file-data",
              };
        case "url":
          return isImage
            ? { type: "image-url", url: part.source.url }
            : { ...fileUrlMediaType, type: "file-url", url: part.source.url };
        case "blob":
          return isImage
            ? { type: "image-url", url: part.source.ref }
            : { ...fileUrlMediaType, type: "file-url", url: part.source.ref };
        case "provider":
          return isImage
            ? { fileId: decodeProviderId(part.source.id), type: "image-file-id" }
            : { fileId: decodeProviderId(part.source.id), type: "file-id" };
      }
    }
    case "provider-opaque":
      return decodeJsonSafe(part.payload);
    default:
      return { text: JSON.stringify(part), type: "text" };
  }
}

function encodeJsonSafe(value: unknown, depth = 0): unknown {
  if (depth > MAX_JSON_DEPTH) {
    throw new Error("Message payload exceeds maximum nesting depth.");
  }
  if (value === null || typeof value !== "object") return value;
  if (value instanceof URL) return { [ENCODED_URL_MARKER]: value.href };
  if (value instanceof Uint8Array) return { [ENCODED_BYTES_MARKER]: bytesToBase64(value) };
  if (value instanceof ArrayBuffer) {
    return { [ENCODED_BYTES_MARKER]: bytesToBase64(new Uint8Array(value)) };
  }
  if (ArrayBuffer.isView(value)) {
    return {
      [ENCODED_BYTES_MARKER]: bytesToBase64(
        new Uint8Array(value.buffer, value.byteOffset, value.byteLength),
      ),
    };
  }
  if (Array.isArray(value)) return value.map((item) => encodeJsonSafe(item, depth + 1));
  const out: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value)) {
    if (FORBIDDEN_KEYS.has(key) || item === undefined) continue;
    out[key] = encodeJsonSafe(item, depth + 1);
  }
  return out;
}

function decodeJsonSafe(value: unknown, depth = 0): unknown {
  if (depth > MAX_JSON_DEPTH) {
    throw new Error("Message payload exceeds maximum nesting depth.");
  }
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map((item) => decodeJsonSafe(item, depth + 1));
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record);
  if (keys.length === 1 && typeof record[ENCODED_URL_MARKER] === "string") {
    return parseAllowedUrl(record[ENCODED_URL_MARKER], ALLOWED_ENCODED_URL_PROTOCOLS);
  }
  if (keys.length === 1 && typeof record[ENCODED_BYTES_MARKER] === "string") {
    return base64ToBytes(record[ENCODED_BYTES_MARKER]);
  }
  const out: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(record)) {
    if (FORBIDDEN_KEYS.has(key)) continue;
    out[key] = decodeJsonSafe(item, depth + 1);
  }
  return out;
}
