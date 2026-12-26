import type { FilePart, ModelMessage, UserContent } from "ai";

import type { AttachmentStager } from "#context/core-host.js";
import type { ContextAccessor } from "#context/key.js";
import { SandboxKey, SessionIdKey } from "#context/keys.js";
import { createLogger } from "#context/logging.js";
import type { HarnessModelMessage } from "#harness/messages.js";
import type { BlobRef, PlatformBlobStore } from "#hosts/storage/blobs.js";
import type { SessionStorage } from "#hosts/fenced/storage.js";
import { parseOutputSchemaField, parseTurnPolicyField } from "#protocol/session-http.js";
import type { TurnMode } from "#protocol/turn-mode.js";
import {
  inlinesSandboxRefAsBytes,
  MAX_FORCED_INLINE_BYTES,
} from "#shared/attachments/sandbox-refs.js";
import { base64ToBytes } from "#shared/bytes.js";
import type {
  AttachmentByteReader,
  AttachmentRenderDecision,
  AttachmentView,
  RenderAttachment,
} from "#shared/harness-definition.js";
import type { JsonObject } from "#shared/json.js";
import {
  MAX_MESSAGE_PARTS,
  type MessageContent,
  type MessageFilePart,
  type MessagePart,
} from "#shared/message-content.js";

import {
  hasForbiddenInternalUriScheme,
  PayloadTooLargeError,
  readLimitedBytes,
  sanitizeMediaType,
} from "./http-security.js";

export const DEFAULT_ATTACHMENT_SPILL_BYTES = 64 * 1024;
export const DEFAULT_MAX_ATTACHMENT_FILE_BYTES = 10 * 1024 * 1024;
export const DEFAULT_MAX_ATTACHMENT_TOTAL_BYTES = 20 * 1024 * 1024;
export const DEFAULT_MAX_ATTACHMENT_FILES = 16;

const EVE_BLOB_PREFIX = "eve-blob://";
const BLOB_META_KEY_PREFIX = "blobmeta:";
const BLOB_ID_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,255}$/;
const SCHEME_PATTERN = /^[a-z][a-z\d+.-]*:/i;
const MULTIPART_FRAMING_OVERHEAD_BYTES = 256 * 1024;
const SAFE_INLINE_EXACT_TYPES = new Set([
  "application/pdf",
  "image/avif",
  "image/gif",
  "image/jpeg",
  "image/png",
  "image/webp",
  "text/plain",
]);

function isSafeInlineMediaType(mediaType: string): boolean {
  if (SAFE_INLINE_EXACT_TYPES.has(mediaType)) return true;
  return mediaType.startsWith("audio/") || mediaType.startsWith("video/");
}

/** Upload size, file count, and blob spill controls for attachments on `createFetchHandler()`. */
export interface FetchAttachmentOptions {
  /** Maximum byte size for a single uploaded attachment. Defaults to `10_485_760` (10 MB). */
  readonly maxFileBytes?: number;
  /** Maximum total upload request size in bytes. Defaults to `20_971_520` (20 MB). */
  readonly maxTotalBytes?: number;
  /** Maximum number of file attachments per request. Defaults to `16`. */
  readonly maxFiles?: number;
  /** Byte threshold above which inline JSON attachments spill to blob storage. Defaults to `65_536` (64 KB). */
  readonly spillThresholdBytes?: number;
}

export interface StoredBlobRecord {
  readonly blobId: string;
  readonly bytes: number;
  readonly filename?: string;
  readonly mediaType: string;
  readonly sha256: string;
}

export interface RuntimeBlobBackend {
  put(input: {
    readonly bytes: Uint8Array;
    readonly filename?: string;
    readonly mediaType: string;
    readonly sessionId: string;
  }): Promise<StoredBlobRecord>;
  get(input: {
    readonly blobId: string;
    readonly ref?: BlobRef;
    readonly sessionId: string;
  }): Promise<{ readonly bytes: Uint8Array; readonly record: StoredBlobRecord } | undefined>;
}

export interface ResolvedAttachmentLimits {
  readonly maxFileBytes: number;
  readonly maxFiles: number;
  readonly maxTotalBytes: number;
  readonly spillThresholdBytes: number;
}

export function resolveAttachmentLimits(
  options?: FetchAttachmentOptions,
): ResolvedAttachmentLimits {
  return {
    maxFileBytes: options?.maxFileBytes ?? DEFAULT_MAX_ATTACHMENT_FILE_BYTES,
    maxFiles: options?.maxFiles ?? DEFAULT_MAX_ATTACHMENT_FILES,
    maxTotalBytes: options?.maxTotalBytes ?? DEFAULT_MAX_ATTACHMENT_TOTAL_BYTES,
    spillThresholdBytes: options?.spillThresholdBytes ?? DEFAULT_ATTACHMENT_SPILL_BYTES,
  };
}

export function isValidBlobId(blobId: string): boolean {
  return BLOB_ID_PATTERN.test(blobId);
}

export function encodeEveBlobUri(sessionId: string, ref: BlobRef): string {
  return `${EVE_BLOB_PREFIX}attachment/${encodeURIComponent(sessionId)}/${encodeURIComponent(ref.id)}?bytes=${ref.bytes}&sha256=${encodeURIComponent(ref.sha256)}`;
}

export function decodeEveBlobUri(
  value: unknown,
): { readonly ref: BlobRef; readonly sessionId: string } | undefined {
  const raw = value instanceof URL ? value.href : typeof value === "string" ? value : undefined;
  if (raw === undefined || !raw.startsWith(EVE_BLOB_PREFIX)) return undefined;
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return undefined;
  }
  const segments = parsed.pathname.replace(/^\/+/, "").split("/");
  if (parsed.host !== "attachment" || segments.length !== 2) return undefined;
  let sessionId: string;
  let blobId: string;
  try {
    sessionId = decodeURIComponent(segments[0]!);
    blobId = decodeURIComponent(segments[1]!);
  } catch {
    return undefined;
  }
  const bytes = Number(parsed.searchParams.get("bytes"));
  const sha256 = parsed.searchParams.get("sha256");
  if (
    sessionId.length === 0 ||
    !isValidBlobId(blobId) ||
    !Number.isSafeInteger(bytes) ||
    bytes < 0 ||
    sha256 === null ||
    sha256.length === 0
  ) {
    return undefined;
  }
  return { ref: { bytes, id: blobId, sha256 }, sessionId };
}

export function createKvRuntimeBlobBackend(
  storage: SessionStorage,
  blobs: PlatformBlobStore,
): RuntimeBlobBackend {
  const metaKey = (sessionId: string, blobId: string) =>
    `${BLOB_META_KEY_PREFIX}${sessionId}:${blobId}`;

  return {
    async get({ blobId, ref, sessionId }) {
      const entry = await storage.get(metaKey(sessionId, blobId));
      if (entry === undefined) return undefined;
      const record = JSON.parse(entry.value) as StoredBlobRecord;
      if (ref !== undefined && (ref.sha256 !== record.sha256 || ref.bytes !== record.bytes)) {
        return undefined;
      }
      const verifiedRef: BlobRef = {
        bytes: record.bytes,
        id: record.blobId,
        sha256: record.sha256,
      };
      try {
        const bytes = await blobs.get(verifiedRef, { context: "attachment", sessionId });
        return { bytes, record };
      } catch {
        return undefined;
      }
    },
    async put({ bytes, filename, mediaType, sessionId }) {
      const safeMediaType = sanitizeMediaType(mediaType);
      const ref = await blobs.put(bytes, { context: "attachment", sessionId });
      const record: StoredBlobRecord = {
        blobId: ref.id,
        bytes: ref.bytes,
        ...(filename !== undefined && filename.length > 0 && { filename }),
        mediaType: safeMediaType,
        sha256: ref.sha256,
      };
      await storage.cas(metaKey(sessionId, ref.id), null, JSON.stringify(record));
      return record;
    },
  };
}

function decodeInlineBinary(
  data: unknown,
  fallbackMediaType?: string,
):
  | { readonly kind: "bytes"; readonly bytes: Uint8Array; readonly mediaType: string }
  | { readonly kind: "url"; readonly url: string }
  | { readonly kind: "forbidden-internal" }
  | { readonly kind: "invalid" } {
  if (data instanceof Uint8Array) {
    return {
      bytes: data,
      kind: "bytes",
      mediaType: fallbackMediaType ?? "application/octet-stream",
    };
  }
  if (data instanceof ArrayBuffer) {
    return {
      bytes: new Uint8Array(data),
      kind: "bytes",
      mediaType: fallbackMediaType ?? "application/octet-stream",
    };
  }
  if (data instanceof URL) {
    if (hasForbiddenInternalUriScheme(data.href)) return { kind: "forbidden-internal" };
    if (data.protocol === "data:") return decodeInlineBinary(data.href, fallbackMediaType);
    return { kind: "url", url: data.href };
  }
  if (typeof data !== "string") return { kind: "invalid" };
  if (hasForbiddenInternalUriScheme(data)) {
    return { kind: "forbidden-internal" };
  }
  if (data.startsWith("data:")) {
    const comma = data.indexOf(",");
    if (comma === -1) return { kind: "invalid" };
    const header = data.slice(5, comma);
    const body = data.slice(comma + 1);
    const semicolon = header.indexOf(";");
    const declaredMedia = (semicolon >= 0 ? header.slice(0, semicolon) : header).trim();
    const mediaType =
      declaredMedia.length > 0 ? declaredMedia : (fallbackMediaType ?? "application/octet-stream");
    if (header.endsWith(";base64")) {
      try {
        return { bytes: base64ToBytes(body), kind: "bytes", mediaType };
      } catch {
        return { kind: "invalid" };
      }
    }
    try {
      return {
        bytes: new TextEncoder().encode(decodeURIComponent(body)),
        kind: "bytes",
        mediaType,
      };
    } catch {
      return { kind: "invalid" };
    }
  }
  if (SCHEME_PATTERN.test(data)) {
    return URL.canParse(data) ? { kind: "url", url: data } : { kind: "invalid" };
  }
  try {
    return {
      bytes: base64ToBytes(data),
      kind: "bytes",
      mediaType: fallbackMediaType ?? "application/octet-stream",
    };
  } catch {
    return { kind: "invalid" };
  }
}

export type AttachmentParseResult =
  | {
      readonly blobs: readonly StoredBlobRecord[];
      readonly fileCount: number;
      readonly message: MessageContent;
      readonly ok: true;
      readonly totalBinaryBytes: number;
    }
  | { readonly error: string; readonly ok: false; readonly status: 400 | 413 };

export async function normalizeAndSpillMessageContent(input: {
  readonly blobs: RuntimeBlobBackend | undefined;
  readonly limits: ResolvedAttachmentLimits;
  readonly raw: unknown;
  readonly sessionId: string;
}): Promise<AttachmentParseResult> {
  const { blobs, limits, raw, sessionId } = input;
  if (typeof raw === "string") {
    return raw.length > 0
      ? { blobs: [], fileCount: 0, message: raw, ok: true, totalBinaryBytes: 0 }
      : { error: "Message must not be empty.", ok: false, status: 400 };
  }
  if (!Array.isArray(raw) || raw.length === 0) {
    return { error: "Message must be a non-empty string or part array.", ok: false, status: 400 };
  }
  if (raw.length > MAX_MESSAGE_PARTS) {
    return {
      error: `Message exceeds maximum of ${MAX_MESSAGE_PARTS} parts.`,
      ok: false,
      status: 400,
    };
  }

  const parts: MessagePart[] = [];
  const storedBlobs: StoredBlobRecord[] = [];
  let fileCount = 0;
  let totalBinaryBytes = 0;

  for (const item of raw) {
    if (item === null || typeof item !== "object") {
      return { error: "Invalid message part.", ok: false, status: 400 };
    }
    const rec = item as Record<string, unknown>;
    if (rec.type === "text") {
      if (typeof rec.text !== "string") {
        return { error: "Text part requires a string text field.", ok: false, status: 400 };
      }
      parts.push({ text: rec.text, type: "text" });
      continue;
    }
    if (rec.type === "file" || rec.type === "image") {
      fileCount += 1;
      if (fileCount > limits.maxFiles) {
        return {
          error: `Attachment count exceeds maximum of ${limits.maxFiles} files.`,
          ok: false,
          status: 400,
        };
      }
      const rawData = rec.type === "image" ? (rec.image ?? rec.data) : rec.data;
      const declaredMedia =
        typeof rec.mediaType === "string" && rec.mediaType.length > 0
          ? rec.mediaType
          : typeof rec.mimeType === "string" && rec.mimeType.length > 0
            ? rec.mimeType
            : rec.type === "image"
              ? "image/png"
              : undefined;
      const filename =
        typeof rec.filename === "string" && rec.filename.length > 0 ? rec.filename : undefined;
      const decoded = decodeInlineBinary(rawData, declaredMedia);
      if (decoded.kind === "forbidden-internal") {
        return {
          error: "Internal blob URIs are not permitted in client input.",
          ok: false,
          status: 400,
        };
      }
      if (decoded.kind === "invalid") {
        return { error: "Invalid file or image attachment payload.", ok: false, status: 400 };
      }
      if (decoded.kind === "url") {
        return {
          error:
            "Remote URL attachments are not permitted on createFetchHandler(); send inline bytes (data URL / base64) or multipart/form-data instead.",
          ok: false,
          status: 400,
        };
      }
      if (decoded.bytes.byteLength > limits.maxFileBytes) {
        return {
          error: `Attachment exceeds maximum size of ${limits.maxFileBytes} bytes.`,
          ok: false,
          status: 413,
        };
      }
      totalBinaryBytes += decoded.bytes.byteLength;
      if (totalBinaryBytes > limits.maxTotalBytes) {
        return {
          error: `Total attachment bytes exceed maximum of ${limits.maxTotalBytes} bytes.`,
          ok: false,
          status: 413,
        };
      }
      const safeMediaType = sanitizeMediaType(decoded.mediaType);
      if (blobs !== undefined && decoded.bytes.byteLength > limits.spillThresholdBytes) {
        const record = await blobs.put({
          bytes: decoded.bytes,
          filename,
          mediaType: safeMediaType,
          sessionId,
        });
        storedBlobs.push(record);
        parts.push({
          data: encodeEveBlobUri(sessionId, {
            bytes: record.bytes,
            id: record.blobId,
            sha256: record.sha256,
          }),
          ...(filename !== undefined && { filename }),
          mediaType: record.mediaType,
          type: "file",
        });
      } else {
        parts.push({
          data: typeof rawData === "string" ? rawData : decoded.bytes,
          ...(filename !== undefined && { filename }),
          mediaType: safeMediaType,
          type: "file",
        });
      }
      continue;
    }
    return {
      error: `Unsupported message part type "${String(rec.type)}".`,
      ok: false,
      status: 400,
    };
  }

  return { blobs: storedBlobs, fileCount, message: parts, ok: true, totalBinaryBytes };
}

export interface ParsedMultipartPayload {
  readonly answersRaw?: unknown;
  readonly deliveryId?: string;
  readonly messageParts: readonly MessagePart[];
  readonly outputSchema?: JsonObject;
  readonly sessionId?: string;
  readonly storedBlobs: readonly StoredBlobRecord[];
  readonly turnPolicy?: TurnMode;
}

function hasValidAnswersArray(raw: unknown): boolean {
  if (!Array.isArray(raw) || raw.length === 0) return false;
  for (const item of raw) {
    if (item === null || typeof item !== "object") return false;
    const interactionId = (item as Record<string, unknown>).interactionId;
    if (typeof interactionId !== "string" || interactionId.length === 0) return false;
  }
  return true;
}

export async function parseMultipartUpload(input: {
  readonly allowAnswers?: boolean;
  readonly blobs: RuntimeBlobBackend | undefined;
  readonly limits: ResolvedAttachmentLimits;
  readonly request: Request;
  readonly resolveSessionId: (
    requestedId: string | undefined,
  ) => Promise<
    | { readonly ok: true; readonly sessionId: string }
    | { readonly ok: false; readonly response: Response }
  >;
}): Promise<
  | { readonly ok: true; readonly payload: ParsedMultipartPayload; readonly sessionId: string }
  | { readonly ok: false; readonly response: Response }
> {
  const { allowAnswers = false, blobs, limits, request, resolveSessionId } = input;
  const fail = (status: number, error: string) => ({
    ok: false as const,
    response: Response.json(
      { error, ok: false },
      { headers: { "cache-control": "no-store" }, status },
    ),
  });

  const maxRawMultipartBytes = limits.maxTotalBytes + MULTIPART_FRAMING_OVERHEAD_BYTES;
  let rawBytes: Uint8Array;
  try {
    rawBytes = await readLimitedBytes(request, maxRawMultipartBytes);
  } catch (error) {
    if (error instanceof PayloadTooLargeError) {
      return fail(413, "Upload exceeds maximum size limit.");
    }
    return fail(400, "Failed to read multipart/form-data body.");
  }

  let formData: FormData;
  try {
    formData = await new Response(new Uint8Array(rawBytes), {
      headers: request.headers,
    }).formData();
  } catch {
    return fail(400, "Invalid multipart/form-data body.");
  }

  const rawSessionId = formData.get("sessionId");
  const requestedId =
    typeof rawSessionId === "string" && rawSessionId.length > 0 ? rawSessionId : undefined;
  const resolved = await resolveSessionId(requestedId);
  if (!resolved.ok) return resolved;
  const { sessionId } = resolved;

  const rawDeliveryId = formData.get("deliveryId");
  const deliveryId =
    typeof rawDeliveryId === "string" && rawDeliveryId.length > 0 ? rawDeliveryId : undefined;
  const rawTurnPolicy = formData.get("turnPolicy");
  const rawTurnPolicyValue =
    typeof rawTurnPolicy === "string" && rawTurnPolicy.length > 0 ? rawTurnPolicy : undefined;
  const parsedTurnPolicy = parseTurnPolicyField(rawTurnPolicyValue);
  if (parsedTurnPolicy instanceof Response) {
    return { ok: false, response: parsedTurnPolicy };
  }

  let rawOutputSchemaValue: unknown;
  const rawOutputSchema = formData.get("outputSchema");
  if (typeof rawOutputSchema === "string" && rawOutputSchema.trim().length > 0) {
    try {
      rawOutputSchemaValue = JSON.parse(rawOutputSchema);
    } catch {
      return fail(400, "Invalid JSON in outputSchema field.");
    }
  }
  const parsedOutputSchema = parseOutputSchemaField(rawOutputSchemaValue);
  if (parsedOutputSchema instanceof Response) {
    return { ok: false, response: parsedOutputSchema };
  }

  let answersRaw: unknown;
  const rawAnswers = formData.get("answers");
  if (typeof rawAnswers === "string" && rawAnswers.trim().length > 0) {
    try {
      answersRaw = JSON.parse(rawAnswers);
    } catch {
      return fail(400, "Invalid JSON in answers field.");
    }
  }

  const rawText = formData.get("text");
  const hasTextField = typeof rawText === "string" && rawText.trim().length > 0;
  const rawMessage = formData.get("message");
  let parsedMessage: unknown;
  let hasMessageField = false;
  if (typeof rawMessage === "string" && rawMessage.trim().length > 0) {
    parsedMessage = rawMessage;
    if (rawMessage.trim().startsWith("[")) {
      try {
        parsedMessage = JSON.parse(rawMessage);
      } catch {
        parsedMessage = rawMessage;
      }
    }
    hasMessageField = !(Array.isArray(parsedMessage) && parsedMessage.length === 0);
  }

  let hasFileEntry = false;
  for (const [, value] of formData.entries()) {
    if (typeof value !== "string") {
      hasFileEntry = true;
      break;
    }
  }

  if (
    allowAnswers &&
    hasValidAnswersArray(answersRaw) &&
    (hasTextField || hasMessageField || hasFileEntry)
  ) {
    return fail(400, "'message' and 'answers' are mutually exclusive.");
  }

  const parts: MessagePart[] = [];
  const storedBlobs: StoredBlobRecord[] = [];
  let fileCount = 0;
  let totalBytes = 0;

  if (hasTextField && typeof rawText === "string") {
    parts.push({ text: rawText, type: "text" });
  }

  if (hasMessageField) {
    if (typeof parsedMessage === "string") {
      parts.push({ text: parsedMessage, type: "text" });
    } else {
      const normalized = await normalizeAndSpillMessageContent({
        blobs,
        limits,
        raw: parsedMessage,
        sessionId,
      });
      if (!normalized.ok) return fail(normalized.status, normalized.error);
      fileCount += normalized.fileCount;
      totalBytes += normalized.totalBinaryBytes;
      if (fileCount > limits.maxFiles) {
        return fail(400, `Attachment count exceeds maximum of ${limits.maxFiles} files.`);
      }
      if (totalBytes > limits.maxTotalBytes) {
        return fail(413, `Total upload size exceeds maximum of ${limits.maxTotalBytes} bytes.`);
      }
      if (typeof normalized.message === "string") {
        parts.push({ text: normalized.message, type: "text" });
      } else {
        parts.push(...normalized.message);
      }
      storedBlobs.push(...normalized.blobs);
    }
  }

  for (const [, value] of formData.entries()) {
    if (typeof value === "string") continue;
    fileCount += 1;
    if (fileCount > limits.maxFiles) {
      return fail(400, `Attachment count exceeds maximum of ${limits.maxFiles} files.`);
    }
    if (value.size > limits.maxFileBytes) {
      return fail(413, `Attachment exceeds maximum size of ${limits.maxFileBytes} bytes.`);
    }
    const bytes = new Uint8Array(await value.arrayBuffer());
    if (bytes.byteLength > limits.maxFileBytes) {
      return fail(413, `Attachment exceeds maximum size of ${limits.maxFileBytes} bytes.`);
    }
    totalBytes += bytes.byteLength;
    if (totalBytes > limits.maxTotalBytes) {
      return fail(413, `Total upload size exceeds maximum of ${limits.maxTotalBytes} bytes.`);
    }
    const mediaType = sanitizeMediaType(value.type.length > 0 ? value.type : undefined);
    const filename = value.name.length > 0 ? value.name : undefined;
    if (blobs !== undefined) {
      const record = await blobs.put({ bytes, filename, mediaType, sessionId });
      storedBlobs.push(record);
      parts.push({
        data: encodeEveBlobUri(sessionId, {
          bytes: record.bytes,
          id: record.blobId,
          sha256: record.sha256,
        }),
        ...(filename !== undefined && { filename }),
        mediaType: record.mediaType,
        type: "file",
      });
    } else {
      parts.push({
        data: bytes,
        ...(filename !== undefined && { filename }),
        mediaType,
        type: "file",
      });
    }
  }

  if (parts.length > MAX_MESSAGE_PARTS) {
    return fail(400, `Message exceeds maximum of ${MAX_MESSAGE_PARTS} parts.`);
  }

  return {
    ok: true,
    payload: {
      ...(answersRaw !== undefined && { answersRaw }),
      ...(deliveryId !== undefined && { deliveryId }),
      messageParts: parts,
      ...(parsedOutputSchema !== undefined && { outputSchema: parsedOutputSchema }),
      ...(requestedId !== undefined && { sessionId: requestedId }),
      storedBlobs,
      ...(parsedTurnPolicy !== undefined && { turnPolicy: parsedTurnPolicy }),
    },
    sessionId,
  };
}

function sanitizeDispositionFilename(filename: string): string {
  return filename.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 128) || "attachment";
}

export function buildBlobHttpResponse(bytes: Uint8Array, record: StoredBlobRecord): Response {
  const safeMediaType = sanitizeMediaType(record.mediaType);
  const allowInline = isSafeInlineMediaType(safeMediaType);
  const headers: Record<string, string> = {
    "cache-control": "private, no-store",
    "content-length": String(bytes.byteLength),
    "content-security-policy": "sandbox",
    "content-type": safeMediaType,
    "x-content-type-options": "nosniff",
  };
  if (!allowInline) {
    const safeName = sanitizeDispositionFilename(record.filename ?? record.blobId);
    headers["content-disposition"] = `attachment; filename="${safeName}"`;
  } else if (record.filename !== undefined && record.filename.length > 0) {
    const safeName = sanitizeDispositionFilename(record.filename);
    headers["content-disposition"] = `inline; filename="${safeName}"`;
  }
  return new Response(new Uint8Array(bytes), { headers, status: 200 });
}

function hasBlobParts(content: unknown): boolean {
  if (!Array.isArray(content)) return false;
  return content.some(
    (part) =>
      part !== null &&
      typeof part === "object" &&
      (part as { readonly type?: unknown }).type === "file" &&
      decodeEveBlobUri((part as FilePart).data) !== undefined,
  );
}

const log = /*#__PURE__*/ createLogger("runtime.attachments");

const HYDRATED_BLOB_PART = Symbol.for("eve:hydrated-blob-part");

function markHydratedBlobPart<T extends object>(part: T): T {
  Object.defineProperty(part, HYDRATED_BLOB_PART, { value: true });
  return part;
}

async function rehydrateBlobParts(
  content: Exclude<UserContent, string>,
  blobs: RuntimeBlobBackend,
  activeSessionId: string | undefined,
  render?: RenderAttachment,
): Promise<Exclude<UserContent, string>> {
  const out = await Promise.all(
    content.map(async (part): Promise<Exclude<UserContent, string>[number][]> => {
      if (part.type !== "file") return [part];
      const decoded = decodeEveBlobUri(part.data);
      if (decoded === undefined) return [part];
      if (activeSessionId === undefined || decoded.sessionId !== activeSessionId) {
        return [
          {
            text: `Attachment ${part.filename ?? decoded.ref.id} is not accessible in this session.`,
            type: "text" as const,
          },
        ];
      }
      let loadedPromise: Promise<Awaited<ReturnType<RuntimeBlobBackend["get"]>>> | undefined;
      const loadBlob = () =>
        (loadedPromise ??= blobs.get({
          blobId: decoded.ref.id,
          ref: decoded.ref,
          sessionId: decoded.sessionId,
        }));
      let label: string | undefined;
      let fallback: string | undefined;
      let forced = false;
      let canInline = false;
      if (render !== undefined) {
        const mediaType = part.mediaType || "application/octet-stream";
        canInline = inlinesSandboxRefAsBytes({
          mediaType,
          path: "",
          size: decoded.ref.bytes,
        });
        const view: AttachmentView = {
          canInline,
          ...(part.filename !== undefined && { filename: part.filename }),
          mediaType,
          size: decoded.ref.bytes,
          source: "user",
          storage: "blob",
        };
        const readBytes: AttachmentByteReader = async () => (await loadBlob())?.bytes ?? null;
        let decision: AttachmentRenderDecision;
        try {
          decision = await render(view, readBytes);
        } catch (error) {
          log.warn("attachment renderer failed, degrading to text reference", {
            error,
            mediaType,
            storage: "blob",
          });
          return [
            {
              text: `Attached file ${part.filename ?? "file"} (${mediaType})`,
              type: "text" as const,
            },
          ];
        }
        if (decision.kind === "note") {
          return [{ text: decision.text, type: "text" as const }];
        }
        forced = decision.force === true;
        label = decision.label;
        fallback = decision.fallback;
        if (forced && !canInline && decoded.ref.bytes > MAX_FORCED_INLINE_BYTES) {
          return [{ text: decision.fallback, type: "text" as const }];
        }
      }
      const loaded = await loadBlob();
      if (
        loaded === undefined ||
        (forced && !canInline && loaded.bytes.byteLength > MAX_FORCED_INLINE_BYTES)
      ) {
        return [
          {
            text:
              fallback ??
              `Attachment ${part.filename ?? decoded.ref.id} could not be loaded from storage.`,
            type: "text" as const,
          },
        ];
      }
      const hydratedPart = markHydratedBlobPart({
        ...part,
        data: loaded.bytes,
        mediaType: part.mediaType || loaded.record.mediaType,
      });
      return label !== undefined
        ? [{ text: label, type: "text" as const }, hydratedPart]
        : [hydratedPart];
    }),
  );
  return out.flat();
}

async function spillLargeInlineParts(
  content: Exclude<UserContent, string>,
  blobs: RuntimeBlobBackend,
  sessionId: string,
  thresholdBytes: number,
): Promise<Exclude<UserContent, string>> {
  return await Promise.all(
    content.map(async (part) => {
      if (part.type !== "file") return part;
      if (decodeEveBlobUri(part.data) !== undefined) return part;
      const decoded = decodeInlineBinary(part.data, part.mediaType);
      if (decoded.kind !== "bytes" || decoded.bytes.byteLength <= thresholdBytes) return part;
      const record = await blobs.put({
        bytes: decoded.bytes,
        filename: (part as MessageFilePart).filename,
        mediaType: decoded.mediaType,
        sessionId,
      });
      return {
        ...part,
        data: encodeEveBlobUri(sessionId, {
          bytes: record.bytes,
          id: record.blobId,
          sha256: record.sha256,
        }),
        mediaType: record.mediaType,
      };
    }),
  );
}

export function createRuntimeAttachmentStager(
  base: AttachmentStager,
  getBlobs: () => RuntimeBlobBackend | undefined,
  spillThresholdBytes = DEFAULT_ATTACHMENT_SPILL_BYTES,
): AttachmentStager {
  const stageUserContent = async (
    message: string | UserContent,
    ctx: ContextAccessor,
  ): Promise<string | UserContent> => {
    if (!Array.isArray(message)) return message;
    const sessionId = ctx.get(SessionIdKey);
    const hasSandbox = ctx.get(SandboxKey) !== undefined;
    const blobs = getBlobs();

    if (hasSandbox) {
      const prepared =
        blobs !== undefined && hasBlobParts(message)
          ? await rehydrateBlobParts(message, blobs, sessionId)
          : message;
      return await base.stageAttachmentsToSandbox(prepared, ctx);
    }

    if (blobs !== undefined && sessionId !== undefined) {
      return await spillLargeInlineParts(message, blobs, sessionId, spillThresholdBytes);
    }
    return message;
  };

  return {
    async hydrateSandboxAttachments(
      messages: readonly ModelMessage[],
      ctx: ContextAccessor,
      render: RenderAttachment,
    ): Promise<ModelMessage[]> {
      const blobs = getBlobs();
      let preHydrated: readonly ModelMessage[] = messages;
      if (blobs !== undefined) {
        const activeSessionId = ctx.get(SessionIdKey);
        let changed = false;
        const next = await Promise.all(
          messages.map(async (message): Promise<ModelMessage> => {
            if (message.role !== "user" || !Array.isArray(message.content)) return message;
            if (!hasBlobParts(message.content)) return message;
            changed = true;
            const content = await rehydrateBlobParts(
              message.content,
              blobs,
              activeSessionId,
              render,
            );
            return { ...message, content };
          }),
        );
        if (changed) preHydrated = next;
      }
      return await base.hydrateSandboxAttachments(preHydrated, ctx, render);
    },
    stageAttachmentsToSandbox: stageUserContent,
    async stageHistoryAttachments(
      messages: readonly HarnessModelMessage[],
      ctx: ContextAccessor,
    ): Promise<HarnessModelMessage[]> {
      return await Promise.all(
        messages.map(async (message) =>
          message.role === "user" && Array.isArray(message.content)
            ? { ...message, content: await stageUserContent(message.content, ctx) }
            : message,
        ),
      );
    },
    stageToolResultMedia: (messages, ctx, options) =>
      base.stageToolResultMedia(messages, ctx, options),
  };
}
