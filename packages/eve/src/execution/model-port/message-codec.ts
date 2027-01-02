import type { ModelMessage } from "ai";

import { AUTHOR_KIND_KEY, isUserMessageKind, MESSAGE_ORIGIN_KEY } from "#harness/messages.js";
import { base64ToBytes, bytesToBase64 } from "#shared/bytes.js";
import type {
  EveFilePart,
  EveFileSource,
  EveMessageKind,
  EveMessageOrigin,
  EveModelMessage,
  EvePart,
  EveProviderOpaquePart,
  EveToolResultPart,
} from "#shared/eve-message.js";
import { isObject } from "#shared/guards.js";
import type { HistoryMessageKind } from "#shared/history-message.js";
import { createModelCallError } from "#shared/model-error.js";
import { definedFields } from "#shared/objects.js";
import { isDeeplyFrozenData } from "#shared/value-delta.js";

const MESSAGE_OPTIONS_MARKER = "__eveMessageProviderOptions";
const ENCODED_URL_MARKER = "__eveUrl";
const ENCODED_BYTES_MARKER = "__eveBytes";
const SANDBOX_SCHEME = "eve-sandbox:";
const BLOB_SCHEME = "eve-blob:";
const MAX_JSON_DEPTH = 64;
const FORBIDDEN_KEYS = /*#__PURE__*/ new Set(["__proto__", "constructor", "prototype"]);
const ALLOWED_URL_PROTOCOLS = /*#__PURE__*/ new Set(["http:", "https:", "data:"]);
const ALLOWED_BLOB_PROTOCOLS = /*#__PURE__*/ new Set([SANDBOX_SCHEME, BLOB_SCHEME]);
const ALLOWED_ENCODED_URL_PROTOCOLS = /*#__PURE__*/ new Set([
  "http:",
  "https:",
  "data:",
  SANDBOX_SCHEME,
]);

type AiProviderOptions = NonNullable<ModelMessage["providerOptions"]>;
type RawMessageEnvelope = ModelMessage & {
  readonly kind?: HistoryMessageKind;
  readonly metadata?: Readonly<Record<string, unknown>>;
  readonly summary?: true;
};

type UserModelMessageWire = Extract<ModelMessage, { readonly role: "user" }> & {
  readonly kind?: HistoryMessageKind;
  readonly metadata?: Readonly<Record<string, unknown>>;
  readonly summary?: true;
};

export function fromAiSdkMessages(messages: readonly ModelMessage[]): EveModelMessage[] {
  return messages.map(fromAiSdkMessage);
}

export function toAiSdkMessages(
  messages: readonly EveModelMessage[],
  options?: { readonly foldCompactionSummary?: boolean },
): ModelMessage[] {
  const encoded = messages.map(toAiSdkMessage);
  return options?.foldCompactionSummary === true ? foldCompactionSummaryMessages(encoded) : encoded;
}

function userContentParts(
  content: UserModelMessageWire["content"],
): Exclude<UserModelMessageWire["content"], string> {
  if (typeof content !== "string") return [...content];
  return content.length > 0 ? [{ text: content, type: "text" }] : [];
}

function mergeRecord<T extends Readonly<Record<string, unknown>>>(
  first: T | undefined,
  second: T | undefined,
): T | undefined {
  if (first === undefined) return second ? ({ ...second } as T) : undefined;
  if (second === undefined) return { ...first } as T;
  return { ...first, ...second } as T;
}

export function foldCompactionSummaryMessages(messages: readonly ModelMessage[]): ModelMessage[] {
  const out: ModelMessage[] = [];
  for (let index = 0; index < messages.length;) {
    const current = messages[index]!;
    if (current.role !== "user" || (current as RawMessageEnvelope).kind !== "context.compaction") {
      out.push(current);
      index += 1;
      continue;
    }
    let folded = current as UserModelMessageWire;
    let nextIndex = index + 1;
    while (nextIndex < messages.length && messages[nextIndex]!.role === "user") {
      const next = messages[nextIndex]! as UserModelMessageWire;
      if (next.kind !== "context.compaction" && next.kind !== undefined && next.kind !== "user") {
        break;
      }
      const parts = [...userContentParts(folded.content), ...userContentParts(next.content)];
      const metadata = mergeRecord(folded.metadata, next.metadata);
      const providerOptions = mergeRecord(folded.providerOptions, next.providerOptions);
      const {
        kind: _kind,
        metadata: _meta,
        providerOptions: _opts,
        summary: _summary,
        ...rest
      } = next;
      folded = {
        ...rest,
        content: parts.length > 0 ? parts : next.content,
        ...(next.kind !== undefined && { kind: next.kind }),
        ...(metadata !== undefined && { metadata }),
        ...(providerOptions !== undefined && { providerOptions }),
        ...(next.summary === true && { summary: true as const }),
        role: "user",
      };
      nextIndex += 1;
      if (next.kind !== "context.compaction") break;
    }
    out.push(folded);
    index = nextIndex;
  }
  return out;
}

function copySafeRecord(
  source: Readonly<Record<string, unknown>> | undefined,
  skip?: (key: string) => boolean,
): Record<string, unknown> | undefined {
  if (source === undefined) return undefined;
  let out: Record<string, unknown> | undefined;
  for (const [key, value] of Object.entries(source)) {
    if (FORBIDDEN_KEYS.has(key) || skip?.(key)) continue;
    (out ??= {})[key] = value;
  }
  return out;
}

const fromAiSdkCache = new WeakMap<ModelMessage, EveModelMessage>();
const toAiSdkCache = new WeakMap<EveModelMessage, ModelMessage>();

function deepFreeze<T>(root: T): T {
  if (root === null || typeof root !== "object" || ArrayBuffer.isView(root)) return root;
  const stack: object[] = [root as object];
  while (stack.length > 0) {
    const current = stack.pop()!;
    if (ArrayBuffer.isView(current) || Object.isFrozen(current)) continue;
    Object.freeze(current);
    if (Array.isArray(current)) {
      for (let i = 0; i < current.length; i += 1) {
        const entry: unknown = current[i];
        if (entry !== null && typeof entry === "object" && !ArrayBuffer.isView(entry)) {
          stack.push(entry);
        }
      }
      continue;
    }
    for (const value of Object.values(current)) {
      if (value !== null && typeof value === "object" && !ArrayBuffer.isView(value)) {
        stack.push(value);
      }
    }
  }
  return root;
}

export function fromAiSdkMessage(message: ModelMessage): EveModelMessage {
  const cached = fromAiSdkCache.get(message);
  if (cached !== undefined) return cached;
  const decoded = deepFreeze(decodeFromAiSdkMessage(message));
  fromAiSdkCache.set(message, decoded);
  return decoded;
}

function decodeFromAiSdkMessage(message: ModelMessage): EveModelMessage {
  const raw = message as RawMessageEnvelope;
  const rawMeta = isObject(raw.metadata) ? raw.metadata : undefined;
  const rawOrigin = rawMeta?.[MESSAGE_ORIGIN_KEY];
  const origin: EveMessageOrigin | undefined =
    rawOrigin === "injected" || rawOrigin === "delegated" ? rawOrigin : undefined;
  const kind: EveMessageKind | undefined =
    typeof rawMeta?.[AUTHOR_KIND_KEY] === "string"
      ? rawMeta[AUTHOR_KIND_KEY]
      : message.role === "user"
        ? raw.kind
        : undefined;
  const metadata = copySafeRecord(
    rawMeta,
    (k) => k === MESSAGE_ORIGIN_KEY || k === AUTHOR_KIND_KEY,
  );
  const envelope = definedFields({
    kind,
    metadata,
    origin,
    summary: raw.summary === true ? (true as const) : undefined,
  });
  const { content, providerOptions, role } = message;
  if (role === "tool") {
    const parts = content.map(fromAiSdkPart) as (EveToolResultPart | EveProviderOpaquePart)[];
    return { ...envelope, content: appendMessageProviderOptions(parts, providerOptions), role };
  }
  const normalized =
    typeof content === "string" && providerOptions === undefined
      ? content
      : appendMessageProviderOptions(
          typeof content === "string"
            ? [{ text: content, type: "text" as const }]
            : content.map(fromAiSdkPart),
          providerOptions,
        );
  return { ...envelope, content: normalized, role };
}

export function toAiSdkMessage(message: EveModelMessage): ModelMessage {
  if (!isDeeplyFrozenData(message)) return encodeToAiSdkMessage(message);
  const cached = toAiSdkCache.get(message);
  if (cached !== undefined) return cached;
  const encoded = deepFreeze(encodeToAiSdkMessage(message));
  toAiSdkCache.set(message, encoded);
  return encoded;
}

function encodeToAiSdkMessage(message: EveModelMessage): ModelMessage {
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
  const metadata = copySafeRecord(message.metadata);
  const finalMeta =
    customKind !== undefined || message.origin !== undefined
      ? {
          ...metadata,
          ...definedFields({
            [AUTHOR_KIND_KEY]: customKind,
            [MESSAGE_ORIGIN_KEY]: message.origin,
          }),
        }
      : metadata;
  const extra = definedFields({
    kind: sdkKind,
    metadata: finalMeta,
    summary: message.summary === true ? (true as const) : undefined,
  });
  if (typeof message.content === "string") {
    return { ...extra, content: message.content, role: message.role } as ModelMessage;
  }
  let providerOptions: AiProviderOptions | undefined;
  const parts: EvePart[] = [];
  for (const part of message.content) {
    if (
      part.type === "provider-opaque" &&
      isObject(part.payload) &&
      part.payload[MESSAGE_OPTIONS_MARKER] === true
    ) {
      providerOptions = decodeJsonSafe(part.payload.providerOptions) as AiProviderOptions;
    } else {
      parts.push(part);
    }
  }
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
    if (key) return key;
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

function opaquePart(
  part: Record<string, unknown>,
  fallbackProvider?: string,
): EveProviderOpaquePart {
  const kind =
    part.type === "custom" && typeof part.kind === "string" && part.kind.length > 0
      ? part.kind
      : part.type === "text" &&
          isObject(part.providerOptions) &&
          isObject(part.providerOptions.anthropic) &&
          part.providerOptions.anthropic.type === "compaction"
        ? "anthropic.compaction"
        : undefined;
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
  const anthropic =
    keys.length === 1 && keys[0] === "anthropic" ? providerOptions.anthropic : undefined;
  if (!isObject(anthropic)) return undefined;
  const subKeys = Object.keys(anthropic);
  return subKeys.length === 1 &&
    subKeys[0] === "signature" &&
    typeof anthropic.signature === "string"
    ? anthropic.signature
    : undefined;
}

function fromAiSdkPart(raw: unknown): EvePart {
  if (!isObject(raw)) return opaquePart({ value: raw });
  const { providerOptions, type } = raw;
  const hasOpts = providerOptions !== undefined;
  if (type === "text" && typeof raw.text === "string") {
    return hasOpts ? opaquePart(raw) : { text: raw.text, type: "text" };
  }
  if (type === "reasoning" && typeof raw.text === "string") {
    if (!hasOpts) return { text: raw.text, type: "reasoning" };
    const signature = extractAnthropicSignatureOnly(providerOptions);
    return signature !== undefined
      ? { signature, text: raw.text, type: "reasoning" }
      : opaquePart(raw);
  }
  if (type === "image" || type === "file") {
    if (hasOpts) return opaquePart(raw);
    const source = extractFileSource(type === "image" ? raw.image : raw.data);
    if (source === undefined) return opaquePart(raw);
    return {
      ...(type === "file" && typeof raw.filename === "string" && { filename: raw.filename }),
      mediaType:
        typeof raw.mediaType === "string"
          ? raw.mediaType
          : type === "image"
            ? "image/*"
            : "application/octet-stream",
      source,
      type: "file",
    };
  }
  if (
    (type === "tool-call" || type === "tool-result") &&
    typeof raw.toolCallId === "string" &&
    typeof raw.toolName === "string"
  ) {
    if (hasOpts) return opaquePart(raw);
    if (type === "tool-call") {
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
      raw.skillLoad !== undefined ||
      (isObject(raw.output) && raw.output.providerOptions !== undefined)
    ) {
      return opaquePart(raw);
    }
    return fromAiSdkToolResult(raw.toolCallId, raw.toolName, raw.output);
  }
  return opaquePart(raw);
}

function fromAiSdkToolResult(callId: string, toolName: string, output: unknown): EveToolResultPart {
  const base = { callId, toolName, type: "tool-result" as const };
  if (!isObject(output) || typeof output.type !== "string") return { ...base, output };
  const t = output.type;
  if (t === "text" || t === "error-text") {
    return { ...base, ...(t === "error-text" && { isError: true }), output: output.value };
  }
  if (t === "json" || t === "error-json") {
    return {
      ...base,
      ...(t === "error-json" && { isError: true }),
      output: output.value,
      ...(typeof output.value === "string" && { outputKind: "json" as const }),
    };
  }
  if (t === "execution-denied") {
    return {
      ...base,
      isError: true,
      output: typeof output.reason === "string" ? output.reason : undefined,
      outputKind: "execution-denied",
    };
  }
  if (t === "content") {
    const items = Array.isArray(output.value) ? output.value : [];
    return { ...base, output: items.map(fromAiSdkToolContentPart), outputKind: "content" };
  }
  return { ...base, output };
}

function fromAiSdkToolContentPart(raw: unknown): EvePart {
  if (!isObject(raw) || raw.providerOptions !== undefined) {
    return opaquePart(isObject(raw) ? raw : { value: raw });
  }
  const t = raw.type;
  const file = (mediaType: string, source: EveFileSource, filename?: unknown): EvePart => ({
    ...(typeof filename === "string" && { filename }),
    mediaType,
    source,
    type: "file",
  });
  if (t === "text" && typeof raw.text === "string") return { text: raw.text, type: "text" };
  if (t === "file" && typeof raw.mediaType === "string") {
    const source = extractFileSource(raw.data);
    if (source !== undefined) return file(raw.mediaType, source, raw.filename);
  }
  if (
    (t === "media" || t === "image-data" || t === "file-data") &&
    typeof raw.data === "string" &&
    typeof raw.mediaType === "string"
  ) {
    return file(
      raw.mediaType,
      { data: raw.data, kind: "base64" },
      t === "file-data" ? raw.filename : undefined,
    );
  }
  if ((t === "image-url" || t === "file-url") && typeof raw.url === "string") {
    const media =
      t === "image-url"
        ? "image/*"
        : typeof raw.mediaType === "string"
          ? raw.mediaType
          : "application/octet-stream";
    return file(
      media,
      isBlobRefUrl(raw.url) ? { kind: "blob", ref: raw.url } : { kind: "url", url: raw.url },
    );
  }
  if (
    t === "image-file-reference" ||
    t === "file-reference" ||
    t === "image-file-id" ||
    t === "file-id"
  ) {
    const references = readReferences(t.endsWith("-id") ? raw.fileId : raw.providerReference, true);
    if (references !== undefined) {
      return file(t.startsWith("image-") ? "image/*" : "application/octet-stream", {
        kind: "provider",
        references,
      });
    }
  }
  return opaquePart(raw);
}

function readReferences(raw: unknown, strict: boolean): Record<string, string> | undefined {
  if (!isObject(raw)) return undefined;
  const out: Record<string, string> = {};
  let count = 0;
  for (const [key, value] of Object.entries(raw)) {
    const valid = !FORBIDDEN_KEYS.has(key) && typeof value === "string" && value.length > 0;
    if (!valid) {
      if (strict) return undefined;
      continue;
    }
    out[key] = value;
    count += 1;
  }
  return strict && count === 0 ? undefined : out;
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
    return /^(?:https?|data):/i.test(raw)
      ? { kind: "url", url: raw }
      : { data: raw, kind: "base64" };
  }
  const binary = binaryToBase64(raw);
  if (binary !== undefined) return { data: binary, kind: "base64" };
  if (isObject(raw)) {
    if (raw.type === "url" && raw.url !== undefined && raw.originalUrl === undefined) {
      return extractFileSource(raw.url);
    }
    if (raw.type === "data" && raw.data !== undefined) return extractFileSource(raw.data);
    if (raw.type === "reference" || raw.type === undefined) {
      const references = readReferences(raw.type === "reference" ? raw.reference : raw, true);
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
  const base = { ...(filename !== undefined && { filename }), mediaType, type: "file" };
  switch (source.kind) {
    case "base64":
      return { ...base, data: tagged ? { data: source.data, type: "data" } : source.data };
    case "url": {
      const url = parseAllowedUrl(source.url, ALLOWED_URL_PROTOCOLS);
      return { ...base, data: tagged ? { type: "url", url } : url };
    }
    case "blob": {
      const url = parseAllowedUrl(source.ref, ALLOWED_BLOB_PROTOCOLS);
      return {
        ...base,
        data: tagged ? { type: "url", url } : url.protocol === BLOB_SCHEME ? source.ref : url,
      };
    }
    case "provider": {
      const reference = readReferences(source.references, false) ?? {};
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
    return { ...(typeof output === "string" && { reason: output }), type: "execution-denied" };
  }
  if (outputKind === "content" && Array.isArray(output)) {
    return {
      type: "content",
      value: (output as readonly EvePart[]).map((item) =>
        item.type === "text"
          ? { text: item.text, type: "text" }
          : item.type === "file"
            ? toAiSdkFilePart(item, true)
            : item.type === "provider-opaque"
              ? decodeJsonSafe(item.payload)
              : { text: JSON.stringify(item), type: "text" },
      ),
    };
  }
  const asText = outputKind === "text" || (outputKind !== "json" && typeof output === "string");
  return {
    type: `${isError ? "error-" : ""}${asText ? "text" : "json"}`,
    value: outputKind === "text" ? String(output) : output,
  };
}

function encodeJsonSafe(value: unknown, depth = 0): unknown {
  if (depth > MAX_JSON_DEPTH) throw new Error("Message payload exceeds maximum nesting depth.");
  if (value === null || typeof value !== "object") return value;
  if (value instanceof URL) return { [ENCODED_URL_MARKER]: value.href };
  const binary = binaryToBase64(value);
  if (binary !== undefined) return { [ENCODED_BYTES_MARKER]: binary };
  if (Array.isArray(value)) return value.map((item) => encodeJsonSafe(item, depth + 1));
  const out: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value)) {
    if (!FORBIDDEN_KEYS.has(key) && item !== undefined) out[key] = encodeJsonSafe(item, depth + 1);
  }
  return out;
}

function decodeJsonSafe(value: unknown, depth = 0): unknown {
  if (depth > MAX_JSON_DEPTH) throw new Error("Message payload exceeds maximum nesting depth.");
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map((item) => decodeJsonSafe(item, depth + 1));
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record);
  if (keys.length === 1) {
    if (typeof record[ENCODED_URL_MARKER] === "string") {
      return parseAllowedUrl(record[ENCODED_URL_MARKER], ALLOWED_ENCODED_URL_PROTOCOLS);
    }
    if (typeof record[ENCODED_BYTES_MARKER] === "string") {
      return base64ToBytes(record[ENCODED_BYTES_MARKER]);
    }
  }
  const out: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(record)) {
    if (!FORBIDDEN_KEYS.has(key)) out[key] = decodeJsonSafe(item, depth + 1);
  }
  return out;
}
