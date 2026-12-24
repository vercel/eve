import { constants as zlibConstants, inflateSync } from "node:zlib";

import { readImageDimensions, type MediaMetadata } from "#shared/attachments/media-metadata.js";
import { INLINE_PDF_MAX_BYTES } from "#shared/attachments/sandbox-refs.js";

const MAX_OBJECT_STREAM_BYTES = 16 * 1024 * 1024;
const MAX_OBJECT_STREAMS = 10_000;

export function readMediaMetadata(bytes: Uint8Array, mediaType: string): MediaMetadata {
  const metadata = { mediaType, size: bytes.byteLength };
  if (mediaType.startsWith("image/")) {
    const dimensions = readImageDimensions(bytes);
    return dimensions === undefined ? metadata : { ...metadata, ...dimensions };
  }
  // Page counts only feed the inline token estimate, so skip scanning PDFs too
  // large to send inline rather than decoding the whole file into a string.
  if (mediaType === "application/pdf" && bytes.byteLength <= INLINE_PDF_MAX_BYTES) {
    const pages = countPdfPages(bytes);
    return pages === undefined ? metadata : { ...metadata, pages };
  }
  return metadata;
}

function countPdfPages(bytes: Uint8Array): number | undefined {
  const buffer = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const text = buffer.toString("latin1");
  const pages = countPageObjects(text) || countObjectStreamPages(buffer, text);
  return pages > 0 ? pages : undefined;
}

function countPageObjects(text: string): number {
  return text.match(/\/Type\s*\/Page(?![A-Za-z])/g)?.length ?? 0;
}

function countObjectStreamPages(buffer: Buffer, text: string): number {
  const objectStream = /\/Type\s*\/ObjStm(?![A-Za-z])/g;
  let pages = 0;
  let streams = 0;
  let budget = MAX_OBJECT_STREAM_BYTES;
  for (let match = objectStream.exec(text); match !== null; match = objectStream.exec(text)) {
    if (++streams > MAX_OBJECT_STREAMS) return 0;
    const keyword = text.indexOf("stream", match.index);
    const end = text.indexOf("endstream", keyword);
    if (keyword < 0 || end < 0) return 0;
    objectStream.lastIndex = end;
    const start = keyword + (text.startsWith("stream\r\n", keyword) ? 8 : 7);
    try {
      const objects = inflateSync(buffer.subarray(start, end), {
        finishFlush: zlibConstants.Z_SYNC_FLUSH,
        maxOutputLength: budget,
      });
      budget -= objects.byteLength;
      pages += countPageObjects(objects.toString("latin1"));
    } catch {
      return 0;
    }
  }
  return pages;
}
