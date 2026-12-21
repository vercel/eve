import { maxBytesOf, readBoundedBytes } from "#attachments/limited-read.js";
import {
  evaluateFilePart,
  formatUploadPolicyViolation,
  isUploadsDisabled,
  type UploadPolicy,
  type UploadPolicyViolation,
} from "#channel/upload-policy.js";
import { mediaTypeEssence, verifyMediaType } from "#shared/attachments/media-metadata.js";

const MAX_UPLOAD_FILENAME_LENGTH = 255;
const DEFAULT_UPLOAD_MEDIA_TYPE = "application/octet-stream";
const MEDIA_TYPE_PATTERN = /^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/;
const EXTENDED_FILENAME_PATTERN = /filename\*\s*=\s*utf-8'[^']*'([^;]+)/i;
const QUOTED_FILENAME_PATTERN = /filename\s*=\s*"((?:[^"\\]|\\.)*)"/i;
const TOKEN_FILENAME_PATTERN = /filename\s*=\s*([^;]+)/i;
const ASCII_CONTROL_MAX = 0x1f;
const ASCII_DELETE = 0x7f;

export interface ParsedSessionUpload {
  readonly bytes: Buffer;
  readonly filename?: string;
  readonly mediaType: string;
}

class UploadTooLargeError extends Error {
  readonly byteLength: number;
  readonly limit: number;

  constructor(limit: number, byteLength: number) {
    super(`Request body exceeds the ${limit}-byte upload limit.`);
    this.name = "UploadTooLargeError";
    this.byteLength = byteLength;
    this.limit = limit;
  }
}

export function uploadPolicyViolationResponse(
  violations: readonly UploadPolicyViolation[],
): Response {
  const [first] = violations;
  if (first === undefined) {
    throw new RangeError("Expected at least one upload policy violation.");
  }

  return Response.json(
    {
      error: formatUploadPolicyViolation(first),
      ok: false,
      violations: violations.map((violation) =>
        violation.kind === "too-large"
          ? {
              byteLength: violation.byteLength,
              filename: violation.filename,
              kind: violation.kind,
              limit: violation.limit,
              mediaType: violation.mediaType,
            }
          : {
              allowedMediaTypes: violation.allowedMediaTypes,
              filename: violation.filename,
              kind: violation.kind,
              mediaType: violation.mediaType,
            },
      ),
    },
    {
      headers: { "cache-control": "no-store" },
      status: first.kind === "too-large" ? 413 : 415,
    },
  );
}

export async function parseSessionUploadRequest(
  request: Request,
  policy: UploadPolicy,
): Promise<ParsedSessionUpload | Response> {
  const filename = readUploadFilename(request);
  const declaredMediaType = readDeclaredMediaType(request);
  if (declaredMediaType instanceof Response) return declaredMediaType;

  if (isUploadsDisabled(policy)) {
    await request.body?.cancel().catch(() => {});
    return uploadPolicyViolationResponse([
      {
        allowedMediaTypes: [],
        kind: "disallowed-media-type",
        mediaType: declaredMediaType,
        ...(filename !== undefined && { filename }),
      },
    ]);
  }

  let bytes: Buffer;
  try {
    bytes = await readBoundedBytes(
      request,
      maxBytesOf(policy),
      (limit, byteLength) => new UploadTooLargeError(limit, byteLength),
    );
  } catch (error) {
    if (error instanceof UploadTooLargeError) {
      return uploadPolicyViolationResponse([
        {
          byteLength: error.byteLength,
          kind: "too-large",
          limit: error.limit,
          mediaType: declaredMediaType,
          ...(filename !== undefined && { filename }),
        },
      ]);
    }
    return Response.json(
      { error: "Unreadable request body.", ok: false },
      { headers: { "cache-control": "no-store" }, status: 400 },
    );
  }

  const mediaType = verifyMediaType(bytes, declaredMediaType);
  const violation = evaluateFilePart(
    {
      data: bytes,
      mediaType,
      type: "file",
      ...(filename !== undefined && { filename }),
    },
    policy,
  );
  if (violation !== null) return uploadPolicyViolationResponse([violation]);

  return { bytes, mediaType, ...(filename !== undefined && { filename }) };
}

function readUploadFilename(request: Request): string | undefined {
  const fromQuery = sanitizeUploadFilename(new URL(request.url).searchParams.get("filename") ?? "");
  if (fromQuery !== undefined) return fromQuery;
  return sanitizeUploadFilename(readContentDispositionFilename(request) ?? "");
}

function readContentDispositionFilename(request: Request): string | undefined {
  const header = request.headers.get("content-disposition");
  if (header === null) return undefined;
  return readExtendedFilename(header) ?? readQuotedFilename(header) ?? readTokenFilename(header);
}

function readExtendedFilename(header: string): string | undefined {
  const encoded = EXTENDED_FILENAME_PATTERN.exec(header)?.[1]?.trim();
  if (encoded === undefined) return undefined;
  try {
    return decodeURIComponent(encoded);
  } catch (error) {
    if (error instanceof URIError) return undefined;
    throw error;
  }
}

function readQuotedFilename(header: string): string | undefined {
  const quoted = QUOTED_FILENAME_PATTERN.exec(header)?.[1];
  return quoted?.replace(/\\(["\\])/g, "$1");
}

function readTokenFilename(header: string): string | undefined {
  return TOKEN_FILENAME_PATTERN.exec(header)?.[1]?.trim();
}

function sanitizeUploadFilename(value: string): string | undefined {
  const withoutControls = stripAsciiControls(value);
  const normalized = withoutControls.replaceAll("\\", "/");
  const basename = normalized.slice(normalized.lastIndexOf("/") + 1).trim();
  if (basename === "" || basename === "." || basename === "..") return undefined;
  return basename.length > MAX_UPLOAD_FILENAME_LENGTH
    ? basename.slice(0, MAX_UPLOAD_FILENAME_LENGTH)
    : basename;
}

function stripAsciiControls(value: string): string {
  let stripped = "";
  for (const character of value) {
    const code = character.charCodeAt(0);
    const isControl = code <= ASCII_CONTROL_MAX || code === ASCII_DELETE;
    if (!isControl) stripped += character;
  }
  return stripped;
}

function readDeclaredMediaType(request: Request): string | Response {
  const raw = request.headers.get("content-type");
  if (raw === null || raw.trim() === "") return DEFAULT_UPLOAD_MEDIA_TYPE;

  const essence = mediaTypeEssence(raw);
  if (!MEDIA_TYPE_PATTERN.test(essence)) {
    return Response.json(
      { error: "Invalid Content-Type header.", ok: false },
      { headers: { "cache-control": "no-store" }, status: 400 },
    );
  }
  return essence;
}
