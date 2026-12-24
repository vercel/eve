import { normalizeModelPath } from "#execution/tools/file-state.js";
import { getSessionTextRangeReader } from "#sandbox/runtime/internal-shell.js";
import { resolveAbsoluteFilePath } from "#sandbox/runtime/require-sandbox.js";
import {
  detectImageMediaType,
  hasPdfHeader,
  type MediaMetadata,
} from "#shared/attachments/media-metadata.js";
import { readMediaMetadata } from "#attachments/read-media-metadata.js";
import {
  INLINE_PDF_MAX_BYTES,
  inlinesSandboxRefAsBytes,
} from "#shared/attachments/sandbox-refs.js";
import type { SandboxSession } from "#shared/sandbox-session.js";
import { readSandboxFileBounded } from "#sandbox/runtime/bounded-read.js";
import { capLineLength, MAX_OUTPUT_BYTES } from "#sandbox/runtime/truncate-output.js";

const READ_FILE_MAX_MIB = INLINE_PDF_MAX_BYTES / (1024 * 1024);

const DEFAULT_OFFSET = 1;
const DEFAULT_LIMIT = 2000;

export interface ReadFileInput {
  readonly filePath: string;
  readonly limit?: number;
  readonly offset?: number;
}

export interface ReadFileResult {
  readonly content: string;
  readonly file?: MediaMetadata;
  readonly nextOffset?: number;
  readonly path: string;
  readonly totalLines: number;
  readonly truncated: boolean;
}

export async function executeReadFileOnSandbox(
  sandbox: SandboxSession,
  args: ReadFileInput,
): Promise<ReadFileResult> {
  const { filePath, offset, limit } = args;

  const resolvedPath = await resolveAbsoluteFilePath(sandbox, filePath);
  const normalizedPath = normalizeModelPath(resolvedPath);

  const effectiveOffset = offset ?? DEFAULT_OFFSET;
  const effectiveLimit = limit ?? DEFAULT_LIMIT;

  if (effectiveOffset < 1) {
    throw new Error(`offset must be >= 1. Received: ${effectiveOffset}.`);
  }

  const rangeReader = getSessionTextRangeReader(sandbox);
  if (rangeReader !== undefined) {
    const ranged = await rangeReader({
      limit: effectiveLimit,
      maxBytes: MAX_OUTPUT_BYTES,
      offset: effectiveOffset,
      path: resolvedPath,
    });
    if (ranged === null) {
      throw new Error(
        `File not found: ${normalizedPath}. Verify the path exists and is accessible in the sandbox.`,
      );
    }
    if (ranged !== undefined && !ranged.text.includes("\0") && !ranged.text.startsWith("%PDF-")) {
      return formatReadFileLines({
        effectiveOffset,
        normalizedPath,
        providerTruncated: ranged.truncated === true,
        selectedLines: splitRangeLines(ranged.text, effectiveLimit),
        totalLines: ranged.totalLines,
      });
    }
  }

  const bytes = await readBoundedFile(sandbox, resolvedPath, normalizedPath);

  if (hasPdfHeader(bytes)) {
    return buildFileReadResult(bytes, normalizedPath, "application/pdf");
  }
  const rawContent = decodeUtf8(bytes);
  if (rawContent === undefined || rawContent.includes("\0")) {
    const imageMediaType = detectImageMediaType(bytes);
    if (imageMediaType !== undefined) {
      return buildFileReadResult(bytes, normalizedPath, imageMediaType);
    }
    throw new Error(
      `File "${normalizedPath}" appears to be a binary file. ` +
        "read_file only supports text files, PNG, JPEG, GIF, or WebP images, and PDFs.",
    );
  }

  const allLines = rawContent.split("\n");
  const totalLines =
    allLines.length > 0 && allLines[allLines.length - 1] === ""
      ? allLines.length - 1
      : allLines.length;

  const startIndex = effectiveOffset - 1;
  const endIndex = Math.min(startIndex + effectiveLimit, totalLines);
  return formatReadFileLines({
    effectiveOffset,
    normalizedPath,
    providerTruncated: false,
    selectedLines: totalLines === 0 ? [] : allLines.slice(startIndex, endIndex),
    totalLines,
  });
}

function splitRangeLines(text: string, limit: number): string[] {
  if (text.length === 0) return [];
  const raw = text.split("\n");
  const lines = raw.length > 0 && raw[raw.length - 1] === "" ? raw.slice(0, -1) : raw;
  return lines.slice(0, limit);
}

function formatReadFileLines(input: {
  readonly effectiveOffset: number;
  readonly normalizedPath: string;
  readonly providerTruncated: boolean;
  readonly selectedLines: readonly string[];
  readonly totalLines: number;
}): ReadFileResult {
  const { effectiveOffset, normalizedPath, providerTruncated, selectedLines, totalLines } = input;
  if (totalLines === 0) {
    if (effectiveOffset > 1) {
      throw new Error(
        `offset ${effectiveOffset} is past the end of the file (0 lines). ` +
          "Use the default offset to read an empty file.",
      );
    }
    return {
      content: "",
      path: normalizedPath,
      totalLines: 0,
      truncated: false,
    };
  }
  if (effectiveOffset > totalLines) {
    throw new Error(`offset ${effectiveOffset} is past the end of the file (${totalLines} lines).`);
  }

  const outputLines: string[] = [];
  let outputBytes = 0;
  let truncatedByBytes = false;

  for (let i = 0; i < selectedLines.length; i++) {
    const lineNumber = effectiveOffset + i;
    const line = capLineLength(selectedLines[i] ?? "");
    const numbered = `${lineNumber}: ${line}`;
    const lineBytes = Buffer.byteLength(numbered, "utf8") + 1;

    if (outputBytes + lineBytes > MAX_OUTPUT_BYTES && outputLines.length > 0) {
      truncatedByBytes = true;
      break;
    }

    outputLines.push(numbered);
    outputBytes += lineBytes;
  }

  const content = outputLines.join("\n");
  const linesReturned = outputLines.length;
  const lastLineReturned = effectiveOffset + linesReturned - 1;
  const isTruncated = lastLineReturned < totalLines || truncatedByBytes || providerTruncated;

  if (isTruncated) {
    return {
      content,
      nextOffset: lastLineReturned + 1,
      path: normalizedPath,
      totalLines,
      truncated: true,
    };
  }

  return {
    content,
    path: normalizedPath,
    totalLines,
    truncated: false,
  };
}

async function readBoundedFile(
  sandbox: SandboxSession,
  resolvedPath: string,
  normalizedPath: string,
): Promise<Uint8Array> {
  const read = await readSandboxFileBounded(sandbox, resolvedPath, INLINE_PDF_MAX_BYTES);
  if (read === null) {
    throw new Error(
      `File not found: ${normalizedPath}. Verify the path exists and is accessible in the sandbox.`,
    );
  }
  if (read.overflowed) {
    if (hasPdfHeader(read.bytes)) {
      throw new Error(
        `PDF "${normalizedPath}" is larger than ${READ_FILE_MAX_MIB} MiB; ` +
          `read_file shows PDFs up to ${READ_FILE_MAX_MIB} MiB. Split it or extract its text in the sandbox first.`,
      );
    }
    throw new Error(
      `File "${normalizedPath}" is larger than ${READ_FILE_MAX_MIB} MiB; ` +
        `read_file reads files up to ${READ_FILE_MAX_MIB} MiB. ` +
        "Read part of it in the sandbox instead, for example with `head`, `tail`, or `sed -n`.",
    );
  }
  return read.bytes;
}

function decodeUtf8(bytes: Uint8Array): string | undefined {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return undefined;
  }
}

function buildFileReadResult(bytes: Uint8Array, path: string, mediaType: string): ReadFileResult {
  const file = readMediaMetadata(bytes, mediaType);
  const pdf = mediaType === "application/pdf";
  if (!inlinesSandboxRefAsBytes({ ...file, path })) {
    throw new Error(
      pdf
        ? `PDF "${path}" is ${bytes.byteLength} bytes; read_file shows PDFs up to ${READ_FILE_MAX_MIB} MiB. ` +
            "Split it or extract its text in the sandbox first."
        : `Image "${path}" is ${describeImage(file)}; read_file shows images up to 3 MiB and ` +
            "8000 pixels per side. Resize or crop it in the sandbox first.",
    );
  }
  const pages =
    file.pages === undefined ? "" : `, ${file.pages} ${file.pages === 1 ? "page" : "pages"}`;
  return {
    content: `${pdf ? "PDF" : "Image"} ${path} (${mediaType}, ${bytes.byteLength} bytes${pages}).`,
    file,
    path,
    totalLines: 0,
    truncated: false,
  };
}

function describeImage(file: MediaMetadata): string {
  const size = `${file.size} bytes`;
  return file.width === undefined ? size : `${file.width}x${file.height} pixels, ${size}`;
}
