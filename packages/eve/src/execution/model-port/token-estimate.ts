import {
  estimateMediaTokens,
  readImageDimensions,
  readSandboxRefMeta,
  type MediaMetadata,
} from "#shared/attachments/media-metadata.js";
import { base64ToBytes, utf8ByteLength } from "#shared/bytes.js";
import { isObject } from "#shared/guards.js";
import { isDeeplyFrozenData } from "#shared/value-delta.js";

const HEADER_BASE64_CHARS = 96 * 1024;
const REMOTE_URL = /^https?:\/\//i;

export function measureValueTokens(value: unknown): Measurement {
  return isPlainArray(value)
    ? measureArray(value)
    : isPlainRecord(value)
      ? measureRecord(value)
      : measure(value);
}

export function estimateTokens(value: unknown, scale = 1): number {
  return estimateMeasuredTokens(measureValueTokens(value), scale);
}

export function estimateMeasuredTokens(measurement: Measurement, scale = 1): number {
  const { bytes, mediaTokens, denseTools } = measurement;
  const calibration = Math.max(1, scale);
  let densityUplift = 0;
  for (const { baseTokens, densityTokens } of denseTools ?? NO_DENSE_TOOLS) {
    densityUplift += Math.max(0, densityTokens - baseTokens * (calibration - 1));
  }
  return (Math.ceil(bytes / 4) + mediaTokens) * calibration + Math.ceil(densityUplift);
}

function isPlainArray(value: unknown): value is readonly unknown[] {
  return Array.isArray(value) && !("toJSON" in value);
}

function isPlainRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  if (value === null || typeof value !== "object" || "toJSON" in value) return false;
  const prototype = Object.getPrototypeOf(value);
  return (
    (prototype === Object.prototype || prototype === null) &&
    estimateFilePartTokens(value) === undefined
  );
}

function measureRecord(record: Readonly<Record<string, unknown>>): Measurement {
  const shell: Record<string, unknown> = Object.create(null);
  let bytes = 0;
  if (record.role === "tool" || record.role === "user") return measure(record);
  let mediaTokens = 0;
  const denseTools: DenseToolMeasurement[] = [];
  for (const [key, item] of Object.entries(record)) {
    if (!isPlainArray(item)) {
      shell[key] = item;
      continue;
    }
    shell[key] = [];
    const measured = measureArray(item);
    bytes += measured.bytes - 2;
    mediaTokens += measured.mediaTokens;
    for (const tool of measured.denseTools ?? NO_DENSE_TOOLS) denseTools.push(tool);
  }
  const measured = measure(shell);
  return {
    bytes: bytes + measured.bytes,
    mediaTokens: mediaTokens + measured.mediaTokens,
    ...(denseTools.length > 0 && { denseTools }),
  };
}

interface Measurement {
  readonly bytes: number;
  readonly mediaTokens: number;
  readonly denseTools?: readonly DenseToolMeasurement[];
}

interface DenseToolMeasurement {
  readonly baseTokens: number;
  readonly densityTokens: number;
}

const NO_DENSE_TOOLS: readonly DenseToolMeasurement[] = [];
const NULL_ITEM: Measurement = { bytes: 4, mediaTokens: 0 };

const itemMeasurements = new WeakMap<object, Measurement>();

function measureArray(items: readonly unknown[]): Measurement {
  let bytes = 2 + Math.max(0, items.length - 1);
  let mediaTokens = 0;
  const denseTools: DenseToolMeasurement[] = [];
  for (const item of items) {
    const measured = measureItem(item);
    bytes += measured.bytes;
    mediaTokens += measured.mediaTokens;
    for (const tool of measured.denseTools ?? NO_DENSE_TOOLS) denseTools.push(tool);
  }
  return { bytes, mediaTokens, ...(denseTools.length > 0 && { denseTools }) };
}

function measureItem(item: unknown): Measurement {
  if (item === null || typeof item !== "object") return measureArrayItem(item);
  const cached = itemMeasurements.get(item);
  if (cached !== undefined) return cached;
  const measured = measureArrayItem(item);
  if (isDeeplyFrozenData(item)) itemMeasurements.set(item, measured);
  return measured;
}

function measureArrayItem(item: unknown): Measurement {
  const measured = measure(item);
  return measured.bytes === 0 ? NULL_ITEM : measured;
}

function stringifyIterative(
  rootValue: unknown,
  replacer: (key: string, value: unknown) => unknown,
): string | undefined {
  type Frame =
    | {
        readonly kind: "array";
        readonly items: readonly unknown[];
        readonly obj: object;
        index: number;
      }
    | {
        readonly kind: "object";
        readonly entries: readonly (readonly [string, unknown])[];
        readonly obj: object;
        index: number;
        wroteAny: boolean;
      };

  const applyReplacer = (key: string, raw: unknown): unknown => {
    let val = raw;
    if (
      val !== null &&
      typeof val === "object" &&
      "toJSON" in val &&
      typeof (val as { readonly toJSON?: unknown }).toJSON === "function"
    ) {
      val = (val as { readonly toJSON: (k: string) => unknown }).toJSON(key);
    }
    return replacer(key, val);
  };

  const parts: string[] = [];
  const ancestors = new Set<object>();
  const stack: Frame[] = [];

  const emitOrPush = (val: unknown, inArray: boolean): boolean => {
    if (val === null) {
      parts.push("null");
      return true;
    }
    switch (typeof val) {
      case "string":
        parts.push(JSON.stringify(val));
        return true;
      case "number":
        parts.push(Number.isFinite(val) ? String(val) : "null");
        return true;
      case "boolean":
        parts.push(val ? "true" : "false");
        return true;
      case "undefined":
      case "function":
      case "symbol":
        if (inArray) {
          parts.push("null");
          return true;
        }
        return false;
      case "bigint":
        throw new TypeError("Do not know how to serialize a BigInt");
      case "object": {
        if (ancestors.has(val)) {
          throw new TypeError("Converting circular structure to JSON");
        }
        ancestors.add(val);
        if (Array.isArray(val)) {
          parts.push("[");
          stack.push({ index: 0, items: val, kind: "array", obj: val });
        } else {
          parts.push("{");
          stack.push({
            entries: Object.entries(val),
            index: 0,
            kind: "object",
            obj: val,
            wroteAny: false,
          });
        }
        return true;
      }
      default:
        return false;
    }
  };

  const rootReplaced = applyReplacer("", rootValue);
  if (!emitOrPush(rootReplaced, false)) return undefined;

  while (stack.length > 0) {
    const frame = stack[stack.length - 1]!;
    if (frame.kind === "array") {
      if (frame.index >= frame.items.length) {
        parts.push("]");
        ancestors.delete(frame.obj);
        stack.pop();
        continue;
      }
      const idx = frame.index;
      frame.index += 1;
      if (idx > 0) parts.push(",");
      const nextVal = applyReplacer(String(idx), frame.items[idx]);
      emitOrPush(nextVal, true);
    } else {
      if (frame.index >= frame.entries.length) {
        parts.push("}");
        ancestors.delete(frame.obj);
        stack.pop();
        continue;
      }
      const [key, rawChild] = frame.entries[frame.index]!;
      frame.index += 1;
      const nextVal = applyReplacer(key, rawChild);
      if (nextVal === undefined || typeof nextVal === "function" || typeof nextVal === "symbol") {
        continue;
      }
      if (frame.wroteAny) parts.push(",");
      frame.wroteAny = true;
      parts.push(`${JSON.stringify(key)}:`);
      emitOrPush(nextVal, false);
    }
  }

  return parts.join("");
}

function measure(value: unknown): Measurement {
  let mediaTokens = 0;
  const target = stripMessageProviderOptions(value);
  const replacer = (_key: string, candidate: unknown): unknown => {
    const media = estimateFilePartTokens(candidate);
    if (media === undefined) return candidate;
    mediaTokens += media;
    const { mediaType, type } = candidate as {
      readonly mediaType?: unknown;
      readonly type: unknown;
    };
    return { mediaType, type };
  };
  let serialized: string | undefined;
  try {
    serialized = JSON.stringify(target, replacer);
  } catch (error) {
    if (!(error instanceof RangeError)) throw error;
    mediaTokens = 0;
    serialized = stringifyIterative(target, replacer);
  }
  const bytes = utf8ByteLength(serialized ?? "");
  const densityTokens =
    serialized !== undefined && serialized.length >= 1_024
      ? isToolMessage(value)
        ? denseTextTokens(serialized, 32, true)
        : isUserMessage(value)
          ? denseTextTokens(serialized, 64, false)
          : 0
      : 0;
  return {
    bytes,
    mediaTokens,
    ...(densityTokens > 0 && {
      denseTools: [{ baseTokens: bytes / 4 + mediaTokens, densityTokens }],
    }),
  };
}

function isToolMessage(value: unknown): boolean {
  if (value === null || typeof value !== "object") return false;
  const message = value as { readonly role?: unknown; readonly content?: unknown };
  return message.role === "tool" && Array.isArray(message.content);
}

function isUserMessage(value: unknown): boolean {
  if (value === null || typeof value !== "object") return false;
  const message = value as { readonly role?: unknown; readonly content?: unknown };
  return (
    message.role === "user" &&
    (typeof message.content === "string" || Array.isArray(message.content))
  );
}

const DENSE_TEXT_CHUNK_CHARS = 65_536;

function denseTextTokens(
  text: string,
  minBonus: number,
  includeSinglePunctuation: boolean,
): number {
  const spans =
    /[A-Za-z0-9+/_=-]{20,}|(?=[A-Za-z0-9]*[A-Za-z])(?=[A-Za-z0-9]*[0-9])[A-Za-z0-9]{8,}|\d+|[{}[\],":]+|\\[nrt]|[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]+/gu;
  let bonus = 0;
  for (let offset = 0; offset < text.length;) {
    let end = Math.min(text.length, offset + DENSE_TEXT_CHUNK_CHARS);
    if (
      end < text.length &&
      text.charCodeAt(end - 1) >= 0xd800 &&
      text.charCodeAt(end - 1) <= 0xdbff
    ) {
      end += 1;
    }
    const chunk = offset === 0 && end === text.length ? text : text.slice(offset, end);
    for (const [span] of chunk.matchAll(spans)) {
      const bytes = utf8ByteLength(span);
      let tokens: number;
      if (/^\d+$/.test(span)) tokens = Math.ceil(span.length / 3);
      else if (span.length >= 8 && /[0-9]/.test(span) && /[A-Za-z]/.test(span)) {
        tokens = span.length / 1.35;
      } else if (/^[{}[\],":\\]/.test(span)) {
        if (!includeSinglePunctuation && (span.length === 1 || span.startsWith("\\"))) continue;
        tokens = Math.ceil(span.length / 2);
      } else if (bytes !== span.length) tokens = bytes / 2.7;
      else continue;
      bonus += Math.max(0, tokens - bytes / 4);
    }
    offset = end;
  }
  return bonus >= minBonus ? bonus : 0;
}

function omitProviderOptions(
  record: Readonly<Record<string, unknown>>,
): Readonly<Record<string, unknown>> {
  if (!Object.hasOwn(record, "providerOptions")) return record;
  const { providerOptions: _ignored, ...rest } = record;
  return rest;
}

function stripToolResultOutputProviderOptions(
  output: Readonly<Record<string, unknown>>,
): Readonly<Record<string, unknown>> {
  let next = omitProviderOptions(output);
  if (next.type === "content" && Array.isArray(next.value)) {
    const items = next.value as readonly unknown[];
    const nextValue = items.map(stripPartProviderOptions);
    if (nextValue.some((entry, index) => entry !== items[index])) {
      next = { ...next, value: nextValue };
    }
  }
  return next;
}

function stripPartProviderOptions(part: unknown): unknown {
  if (!isObject(part)) return part;
  let next: Readonly<Record<string, unknown>> = omitProviderOptions(part);
  if (next.type === "provider-opaque" && isObject(next.payload)) {
    const cleanedPayload = stripPartProviderOptions(next.payload);
    if (cleanedPayload !== next.payload) {
      next = { ...next, payload: cleanedPayload };
    }
  }
  if (next.type === "tool-result" && isObject(next.output)) {
    const cleanedOutput = stripToolResultOutputProviderOptions(next.output);
    if (cleanedOutput !== next.output) {
      next = { ...next, output: cleanedOutput };
    }
  }
  return next;
}

function stripMessageProviderOptions(value: unknown): unknown {
  if (!isObject(value)) return value;
  const cleaned = stripPartProviderOptions(value) as Readonly<Record<string, unknown>>;
  const { content } = cleaned;
  if (typeof cleaned.role === "string" && Array.isArray(content)) {
    const nextContent = content.map(stripPartProviderOptions);
    if (nextContent.some((part, index) => part !== content[index])) {
      return { ...cleaned, content: nextContent };
    }
  }
  return cleaned;
}

function estimateFilePartTokens(value: unknown): number | undefined {
  if (value === null || typeof value !== "object") return undefined;
  const part = value as {
    readonly data?: unknown;
    readonly image?: unknown;
    readonly mediaType?: unknown;
    readonly type?: unknown;
  };
  if (part.type === "image" && part.image !== undefined) {
    return estimateFileDataTokens(
      part.image,
      typeof part.mediaType === "string" ? part.mediaType : "image/*",
    );
  }
  if ((part.type !== "file" && part.type !== "media") || typeof part.mediaType !== "string") {
    return undefined;
  }
  return estimateFileDataTokens(part.data, part.mediaType);
}

const sandboxRefTokens = (value: unknown) => {
  const ref = readSandboxRefMeta(value);
  return ref === undefined
    ? undefined
    : { tokens: ref.inlinesAsBytes ? estimateMediaTokens(ref) : undefined };
};

function estimateFileDataTokens(data: unknown, mediaType: string): number | undefined {
  const directRef = sandboxRefTokens(data);
  if (directRef !== undefined) return directRef.tokens;
  if (data instanceof URL) return estimateRemoteTokens(mediaType);
  if (isTaggedFileData(data)) {
    if (data.type === "data") return estimateInlineTokens(data.data, mediaType);
    if (data.type === "url") {
      const ref = sandboxRefTokens(data.url);
      return ref !== undefined ? ref.tokens : estimateRemoteTokens(mediaType);
    }
    return data.type === "reference" ? estimateRemoteTokens(mediaType) : undefined;
  }
  return estimateInlineTokens(data, mediaType);
}

function isTaggedFileData(
  value: unknown,
): value is { readonly type: string; readonly data?: unknown; readonly url?: unknown } {
  return (
    value !== null &&
    typeof value === "object" &&
    !(value instanceof Uint8Array) &&
    !(value instanceof ArrayBuffer) &&
    typeof (value as { readonly type?: unknown }).type === "string"
  );
}

function estimateRemoteTokens(mediaType: string): number | undefined {
  return mediaType.startsWith("image/") ? estimateMediaTokens({ mediaType, size: 0 }) : undefined;
}

function estimateInlineTokens(data: unknown, mediaType: string): number | undefined {
  if (typeof data === "string") {
    if (REMOTE_URL.test(data)) return estimateRemoteTokens(mediaType);
    const base64 = data.startsWith("data:") ? data.slice(data.indexOf(",") + 1) : data;
    const size = Math.floor((base64.length * 3) / 4);
    return estimateMediaTokens(withHeaderMetadata(base64Header(base64), mediaType, size));
  }
  if (data instanceof Uint8Array || data instanceof ArrayBuffer) {
    const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
    return estimateMediaTokens(withHeaderMetadata(bytes, mediaType, bytes.byteLength));
  }
  return undefined;
}

function base64Header(base64: string): Uint8Array {
  return base64ToBytes(base64.slice(0, HEADER_BASE64_CHARS));
}

function withHeaderMetadata(header: Uint8Array, mediaType: string, size: number): MediaMetadata {
  if (!mediaType.startsWith("image/")) return { mediaType, size };
  return { ...readImageDimensions(header), mediaType, size };
}
