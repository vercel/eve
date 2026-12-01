import { resolveAbsoluteFilePath } from "#execution/sandbox/require-sandbox.js";
import { capLineLength, MAX_OUTPUT_BYTES } from "#execution/sandbox/truncate-output.js";
import { normalizeModelPath } from "#execution/tools/file-state.js";
import {
  detectImageMediaType,
  hasPdfHeader,
  type MediaMetadata,
} from "#internal/attachments/media-metadata.js";
import { readMediaMetadata } from "#internal/attachments/read-media-metadata.js";
import { inlinesSandboxRefAsBytes } from "#internal/attachments/sandbox-refs.js";
import type { SandboxSession } from "#shared/sandbox-session.js";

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
  const resolvedPath = await resolveAbsoluteFilePath(sandbox, args.filePath);
  const normalizedPath = normalizeModelPath(resolvedPath);
  const bytes = await sandbox.readBinaryFile({ path: resolvedPath });
  if (bytes === null) {
    throw new Error(
      `File not found: ${normalizedPath}. Verify the path exists and is accessible in the sandbox.`,
    );
  }
  if (hasPdfHeader(bytes)) return buildMediaResult(bytes, normalizedPath, "application/pdf");

  let rawContent: string | undefined;
  try {
    rawContent = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {}
  if (rawContent === undefined || rawContent.includes("\0")) {
    const imageMediaType = detectImageMediaType(bytes);
    if (imageMediaType !== undefined)
      return buildMediaResult(bytes, normalizedPath, imageMediaType);
    throw new Error(
      `File "${normalizedPath}" appears to be a binary file. ` +
        "read_file only supports text files, PNG, JPEG, GIF, or WebP images, and PDFs.",
    );
  }

  const effectiveOffset = args.offset ?? 1;
  const effectiveLimit = args.limit ?? 2000;
  if (effectiveOffset < 1) throw new Error(`offset must be >= 1. Received: ${effectiveOffset}.`);

  const allLines = rawContent.split("\n");
  const totalLines =
    allLines.length > 0 && allLines[allLines.length - 1] === ""
      ? allLines.length - 1
      : allLines.length;
  if (totalLines === 0) {
    if (effectiveOffset > 1) {
      throw new Error(
        `offset ${effectiveOffset} is past the end of the file (0 lines). ` +
          "Use the default offset to read an empty file.",
      );
    }
    return { content: "", path: normalizedPath, totalLines: 0, truncated: false };
  }
  if (effectiveOffset > totalLines) {
    throw new Error(`offset ${effectiveOffset} is past the end of the file (${totalLines} lines).`);
  }

  const selectedLines = allLines.slice(
    effectiveOffset - 1,
    Math.min(effectiveOffset - 1 + effectiveLimit, totalLines),
  );
  const outputLines: string[] = [];
  let outputBytes = 0;
  let truncatedByBytes = false;
  for (let i = 0; i < selectedLines.length; i++) {
    const numbered = `${effectiveOffset + i}: ${capLineLength(selectedLines[i] ?? "")}`;
    const lineBytes = Buffer.byteLength(numbered, "utf8") + 1;
    if (outputBytes + lineBytes > MAX_OUTPUT_BYTES && outputLines.length > 0) {
      truncatedByBytes = true;
      break;
    }
    outputLines.push(numbered);
    outputBytes += lineBytes;
  }

  const lastLineReturned = effectiveOffset + outputLines.length - 1;
  const truncated = lastLineReturned < totalLines || truncatedByBytes;
  return {
    content: outputLines.join("\n"),
    ...(truncated && { nextOffset: lastLineReturned + 1 }),
    path: normalizedPath,
    totalLines,
    truncated,
  };
}

function buildMediaResult(bytes: Uint8Array, path: string, mediaType: string): ReadFileResult {
  const file = readMediaMetadata(bytes, mediaType);
  const pdf = mediaType === "application/pdf";
  if (!inlinesSandboxRefAsBytes({ ...file, path })) {
    const imgDesc =
      file.width === undefined
        ? `${file.size} bytes`
        : `${file.width}x${file.height} pixels, ${file.size} bytes`;
    throw new Error(
      pdf
        ? `PDF "${path}" is ${bytes.byteLength} bytes; read_file shows PDFs up to 20 MiB. Split it or extract its text in the sandbox first.`
        : `Image "${path}" is ${imgDesc}; read_file shows images up to 3 MiB and 8000 pixels per side. Resize or crop it in the sandbox first.`,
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
