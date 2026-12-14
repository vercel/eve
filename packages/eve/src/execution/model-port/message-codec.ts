import type { ModelMessage } from "ai";

import { AUTHOR_KIND_KEY, isUserMessageKind, MESSAGE_ORIGIN_KEY } from "#harness/messages.js";
import { base64ToBytes, bytesToBase64 } from "#shared/bytes.js";
import type {
  EveFilePart,
  EveFileSource,
  EveModelMessage,
  EveMessageKind,
  EveMessageOrigin,
  EvePart,
  EveProviderOpaquePart,
  EveToolResultPart,
} from "#shared/eve-message.js";
import { isObject } from "#shared/guards.js";
import type { HistoryMessageKind } from "#shared/history-message.js";
import { createModelCallError } from "#shared/model-error.js";

const MESSAGE_OPTIONS_MARKER = "__eveMessageProviderOptions";
const ENCODED_URL_MARKER = "__eveUrl";
const ENCODED_BYTES_MARKER = "__eveBytes";
const SANDBOX_SCHEME = "eve-sandbox:";
const BLOB_SCHEME = "eve-blob:";
const MAX_JSON_DEPTH = 64;
const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const ALLOWED_URL_PROTOCOLS = new Set(["http:", "https:", "data:"]);
const ALLOWED_BLOB_PROTOCOLS = new Set([SANDBOX_SCHEME, BLOB_SCHEME]);
const ALLOWED_ENCODED_URL_PROTOCOLS = new Set(["http:", "https:", "data:", SANDBOX_SCHEME]);
const LEGACY_ONLY_PART_TYPES = new Set([
  "image",
  "custom",
  "reasoning-file",
  "tool-approval-request",
  "tool-approval-response",
]);

type AiProviderOptions = NonNullable<ModelMessage["providerOptions"]>;

type RawMessageEnvelope = ModelMessage & {
  readonly kind?: HistoryMessageKind;
  readonly metadata?: Readonly<Record<string, unknown>>;
  readonly summary?: true;
};

export function fromAiSdkMessages(messages: readonly ModelMessage[]): EveModelMessage[] {
  return messages.map(fromAiSdkMessage);
}

export function toAiSdkMessages(messages: readonly EveModelMessage[]): ModelMessage[] {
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
  return toAiSdkMessage(value as EveModelMessage);
}

function readEnvelopeFields(message: ModelMessage): {
  readonly kind?: EveMessageKind;
  readonly origin?: EveMessageOrigin;
  readonly summary?: true;
  readonly metadata?: Readonly<Record<string, unknown>>;
} {
  const raw = message as RawMessageEnvelope;
  const rawMetadata = isObject(raw.metadata) ? raw.metadata : undefined;
  const origin: EveMessageOrigin | undefined =
    rawMetadata?.[MESSAGE_ORIGIN_KEY] === "injected" ? "injected" : undefined;
  const authorKind =
    typeof rawMetadata?.[AUTHOR_KIND_KEY] === "string" ? rawMetadata[AUTHOR_KIND_KEY] : undefined;
  const kind: EveMessageKind | undefined =
    authorKind ?? (message.role === "user" ? raw.kind : undefined);
  let metadata: Record<string, unknown> | undefined;
  if (rawMetadata !== undefined) {
    for (const [key, value] of Object.entries(rawMetadata)) {
      if (key === MESSAGE_ORIGIN_KEY || key === AUTHOR_KIND_KEY || FORBIDDEN_KEYS.has(key)) {
        continue;
      }
      metadata ??= {};
      metadata[key] = value;
    }
  }
  return {
    ...(kind !== undefined && { kind }),
    ...(origin !== undefined && { origin }),
    ...(raw.summary === true && { summary: true as const }),
    ...(metadata !== undefined && { metadata }),
  };
}

function buildSdkMetadata(
  message: EveModelMessage,
  customKind: string | undefined,
): Record<string, unknown> | undefined {
  let out: Record<string, unknown> | undefined;
  if (message.metadata !== undefined) {
    for (const [key, value] of Object.entries(message.metadata)) {
      if (FORBIDDEN_KEYS.has(key)) continue;
      out ??= {};
      out[key] = value;
    }
  }
  if (customKind !== undefined) {
    out ??= {};
    out[AUTHOR_KIND_KEY] = customKind;
  }
  if (message.origin === "injected") {
    out ??= {};
    out[MESSAGE_ORIGIN_KEY] = "injected";
  }
  return out;
}

export function fromAiSdkMessage(message: ModelMessage): EveModelMessage {
  const providerOptions = message.providerOptions;
  const envelope = readEnvelopeFields(message);
  if (message.role === "tool") {
    const toolParts = message.content.map(fromAiSdkPart) as (
      | EveToolResultPart
      | EveProviderOpaquePart
    )[];
    return {
      ...envelope,
      content: appendMessageProviderOptions(toolParts, providerOptions),
      role: "tool",
    };
  }
  const { content } = message;
  const normalizedContent =
    typeof content === "string" && providerOptions === undefined
      ? content
      : appendMessageProviderOptions(
          typeof content === "string"
            ? [{ text: content, type: "text" as const }]
            : content.map(fromAiSdkPart),
          providerOptions,
        );
  return { ...envelope, content: normalizedContent, role: message.role };
}

function buildSdkEnvelope(message: EveModelMessage): Record<string, unknown> {
  const isUser = message.role === "user";
  const builtinKind =
    isUser && message.kind !== undefined && isUserMessageKind(message.kind)
      ? message.kind
      : undefined;
  const customKind =
    message.kind !== undefined && builtinKind === undefined ? message.kind : undefined;
  const sdkKind = isUser
    ? (builtinKind ??
      (customKind !== undefined || message.origin === "injected"
        ? "context.instruction"
        : undefined))
    : undefined;
  const metadata = buildSdkMetadata(message, customKind);
  return {
    ...(sdkKind !== undefined && { kind: sdkKind }),
    ...(metadata !== undefined && { metadata }),
    ...(message.summary === true && { summary: true as const }),
  };
}

export function toAiSdkMessage(message: EveModelMessage): ModelMessage {
  const extra = buildSdkEnvelope(message);
  if (typeof message.content === "string") {
    return { ...extra, content: message.content, role: message.role } as ModelMessage;
  }
  const { parts, providerOptions } = splitMessageProviderOptions(message.content);
  const content =
    message.role === "system"
      ? parts.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("")
      : parts.map(toAiSdkPart);
  return {
    ...extra,
    content,
    ...(providerOptions !== undefined && { providerOptions }),
    role: message.role,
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
    case "error-text":
      return {
        callId,
        ...(output.type === "error-text" && { isError: true }),
        output: output.value,
        toolName,
        type: "tool-result",
      };
    case "json":
    case "error-json":
      return {
        callId,
        ...(output.type === "error-json" && { isError: true }),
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
    case "file": {
      const source = extractFileSource(raw.data);
      return source !== undefined && typeof raw.mediaType === "string"
        ? {
            ...(typeof raw.filename === "string" && { filename: raw.filename }),
            mediaType: raw.mediaType,
            source,
            type: "file",
          }
        : opaquePart(raw);
    }
    case "media":
    case "image-data":
    case "file-data":
      return typeof raw.data === "string" && typeof raw.mediaType === "string"
        ? {
            ...(raw.type === "file-data" &&
              typeof raw.filename === "string" && { filename: raw.filename }),
            mediaType: raw.mediaType,
            source: { data: raw.data, kind: "base64" },
            type: "file",
          }
        : opaquePart(raw);
    case "image-url":
    case "file-url":
      return typeof raw.url === "string"
        ? {
            mediaType:
              raw.type === "image-url"
                ? "image/*"
                : typeof raw.mediaType === "string"
                  ? raw.mediaType
                  : "application/octet-stream",
            source: isBlobRefUrl(raw.url)
              ? { kind: "blob", ref: raw.url }
              : { kind: "url", url: raw.url },
            type: "file",
          }
        : opaquePart(raw);
    case "image-file-reference":
    case "file-reference":
    case "image-file-id":
    case "file-id": {
      const references = copyReferences(
        raw.type.endsWith("-id") ? raw.fileId : raw.providerReference,
      );
      return references !== undefined
        ? {
            mediaType: raw.type.startsWith("image-") ? "image/*" : "application/octet-stream",
            source: { kind: "provider", references },
            type: "file",
          }
        : opaquePart(raw);
    }
    default:
      return opaquePart(raw);
  }
}

function copyReferences(raw: unknown): Record<string, string> | undefined {
  if (!isObject(raw)) return undefined;
  const entries = Object.entries(raw);
  if (entries.length === 0) return undefined;
  const out: Record<string, string> = {};
  for (const [key, value] of entries) {
    if (FORBIDDEN_KEYS.has(key) || typeof value !== "string" || value.length === 0) {
      return undefined;
    }
    out[key] = value;
  }
  return out;
}

function sanitizeReferences(raw: Readonly<Record<string, string>>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (!FORBIDDEN_KEYS.has(key) && typeof value === "string" && value.length > 0) {
      out[key] = value;
    }
  }
  return out;
}

function binaryToBase64(value: unknown): string | undefined {
  if (value instanceof Uint8Array) return bytesToBase64(value);
  if (value instanceof ArrayBuffer) return bytesToBase64(new Uint8Array(value));
  if (ArrayBuffer.isView(value)) {
    return bytesToBase64(new Uint8Array(value.buffer, value.byteOffset, value.byteLength));
  }
  return undefined;
}

function isBlobRefUrl(raw: string): boolean {
  return raw.startsWith(SANDBOX_SCHEME) || raw.startsWith(BLOB_SCHEME);
}

function extractFileSource(raw: unknown): EveFileSource | undefined {
  if (raw instanceof URL) {
    return isBlobRefUrl(raw.href)
      ? { kind: "blob", ref: raw.href }
      : { kind: "url", url: raw.href };
  }
  if (typeof raw === "string") {
    if (isBlobRefUrl(raw)) return { kind: "blob", ref: raw };
    if (/^(?:https?|data):/i.test(raw)) return { kind: "url", url: raw };
    return { data: raw, kind: "base64" };
  }
  const binary = binaryToBase64(raw);
  if (binary !== undefined) return { data: binary, kind: "base64" };
  if (isObject(raw)) {
    if (raw.type === "url" && raw.url !== undefined && raw.originalUrl === undefined) {
      return extractFileSource(raw.url);
    }
    if (raw.type === "data" && raw.data !== undefined) {
      return extractFileSource(raw.data);
    }
    if (raw.type === "reference") {
      const references = copyReferences(raw.reference);
      return references !== undefined ? { kind: "provider", references } : undefined;
    }
    if (raw.type === undefined) {
      const references = copyReferences(raw);
      if (references !== undefined) return { kind: "provider", references };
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

function toAiSdkFilePart(part: EveFilePart, tagged = false): Record<string, unknown> {
  const { filename, mediaType, source } = part;
  const base = {
    ...(filename !== undefined && { filename }),
    mediaType,
    type: "file",
  };
  switch (source.kind) {
    case "base64":
      return { ...base, data: tagged ? { data: source.data, type: "data" } : source.data };
    case "url": {
      const url = parseAllowedUrl(source.url, ALLOWED_URL_PROTOCOLS);
      return { ...base, data: tagged ? { type: "url", url } : url };
    }
    case "blob": {
      const url = parseAllowedUrl(source.ref, ALLOWED_BLOB_PROTOCOLS);
      if (url.protocol === BLOB_SCHEME) {
        return { ...base, data: tagged ? { type: "url", url } : source.ref };
      }
      return { ...base, data: tagged ? { type: "url", url } : url };
    }
    case "provider": {
      const reference = sanitizeReferences(source.references);
      if (Object.keys(reference).length === 0) {
        throw createModelCallError({
          message: "Provider file reference must include at least one non-empty provider entry.",
          reason: { kind: "request_rejected" },
          retryable: false,
        });
      }
      return { ...base, data: { reference, type: "reference" } };
    }
  }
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
    case "file":
      return toAiSdkFilePart(part, true);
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
  const binary = binaryToBase64(value);
  if (binary !== undefined) return { [ENCODED_BYTES_MARKER]: binary };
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
