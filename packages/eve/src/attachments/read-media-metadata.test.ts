import { deflateSync } from "node:zlib";

import { describe, expect, it, vi } from "vitest";

import { readMediaMetadata } from "#attachments/read-media-metadata.js";
import { pngBytes } from "#testing/channel-fixtures/media-fixtures.js";

function gifBytes(width: number, height: number): Buffer {
  const bytes = Buffer.alloc(13);
  bytes.write("GIF89a", 0, "latin1");
  bytes.writeUInt16LE(width, 6);
  bytes.writeUInt16LE(height, 8);
  return bytes;
}

function jpegBytes(width: number, height: number): Buffer {
  const app0 = Buffer.from([0xff, 0xe0, 0x00, 0x10, ...Buffer.alloc(14)]);
  const sof0 = Buffer.alloc(19);
  sof0.writeUInt16BE(0xffc0, 0);
  sof0.writeUInt16BE(17, 2);
  sof0.writeUInt8(8, 4);
  sof0.writeUInt16BE(height, 5);
  sof0.writeUInt16BE(width, 7);
  return Buffer.concat([Buffer.from([0xff, 0xd8]), app0, sof0]);
}

function webpBytes(chunk: "VP8 " | "VP8L" | "VP8X", width: number, height: number): Buffer {
  const bytes = Buffer.alloc(32);
  bytes.write("RIFF", 0, "latin1");
  bytes.write("WEBP", 8, "latin1");
  bytes.write(chunk, 12, "latin1");
  if (chunk === "VP8 ") {
    bytes.set([0x9d, 0x01, 0x2a], 23);
    bytes.writeUInt16LE(width, 26);
    bytes.writeUInt16LE(height, 28);
  } else if (chunk === "VP8L") {
    bytes.writeUInt8(0x2f, 20);
    bytes.writeUInt32LE(((width - 1) | ((height - 1) << 14)) >>> 0, 21);
  } else {
    bytes.writeUIntLE(width - 1, 24, 3);
    bytes.writeUIntLE(height - 1, 27, 3);
  }
  return bytes;
}

function objectStreamPdf(objects: Buffer): Buffer {
  return Buffer.concat([
    Buffer.from(
      `%PDF-1.5\n1 0 obj\n<< /Type /ObjStm /Filter /FlateDecode /Length ${objects.byteLength} >>\nstream\n`,
      "latin1",
    ),
    objects,
    Buffer.from("\nendstream\nendobj\n", "latin1"),
  ]);
}

describe("readMediaMetadata", () => {
  it.each([
    ["PNG", pngBytes(640, 480), "image/png"],
    ["GIF", gifBytes(640, 480), "image/gif"],
    ["JPEG", jpegBytes(640, 480), "image/jpeg"],
    ["lossy WebP", webpBytes("VP8 ", 640, 480), "image/webp"],
    ["lossless WebP", webpBytes("VP8L", 640, 480), "image/webp"],
    ["extended WebP", webpBytes("VP8X", 640, 480), "image/webp"],
  ])("reads %s dimensions from the header", (_format, bytes, mediaType) => {
    expect(readMediaMetadata(bytes, mediaType)).toMatchObject({ height: 480, width: 640 });
  });

  it("counts PDF page objects without counting the page tree", () => {
    const pdf = Buffer.from(
      "%PDF-1.4\n1 0 obj << /Type /Pages /Count 2 >>\n2 0 obj << /Type /Page >>\n3 0 obj << /Type/Page >>",
      "latin1",
    );

    expect(readMediaMetadata(pdf, "application/pdf")).toMatchObject({ pages: 2 });
  });

  it("counts PDF page objects packed in a compressed object stream", () => {
    const pdf = objectStreamPdf(
      deflateSync("<< /Type /Pages /Count 2 >> << /Type /Page >> << /Type/Page >>"),
    );

    expect(readMediaMetadata(pdf, "application/pdf")).toMatchObject({ pages: 2 });
  });

  it("leaves the PDF page count out when an object stream inflates past the budget", () => {
    const pdf = objectStreamPdf(deflateSync(`<< /Type /Page >>${" ".repeat(17 * 1024 * 1024)}`));

    expect(readMediaMetadata(pdf, "application/pdf").pages).toBeUndefined();
  });

  it("inflates each object stream once however many markers precede it", () => {
    const pdf = Buffer.concat([
      Buffer.from("%PDF-1.5\n<< /Type /ObjStm /Type /ObjStm >>\nstream\n", "latin1"),
      deflateSync("<< /Type /Page >>"),
      Buffer.from("\nendstream\n", "latin1"),
    ]);

    expect(readMediaMetadata(pdf, "application/pdf")).toMatchObject({ pages: 1 });
  });

  it("leaves the PDF page count out past the object stream limit", () => {
    const stream = objectStreamPdf(deflateSync("<< /Type /Page >>"));
    const pdf = Buffer.concat(Array.from({ length: 10_001 }, () => stream));

    expect(readMediaMetadata(pdf, "application/pdf").pages).toBeUndefined();
  });

  it("leaves dimensions out when the header is not a known image format", () => {
    expect(readMediaMetadata(Buffer.from("not an image"), "image/heic")).toEqual({
      mediaType: "image/heic",
      size: 12,
    });
  });

  it("skips counting pages of a PDF too large to send inline", () => {
    const bytes = Buffer.alloc(20 * 1024 * 1024 + 1, 0x20);
    bytes.write("%PDF-1.7\n1 0 obj << /Type /Page >> endobj\n", 0, "latin1");
    const toString = vi.spyOn(Buffer.prototype, "toString");
    try {
      expect(readMediaMetadata(bytes, "application/pdf")).toEqual({
        mediaType: "application/pdf",
        size: bytes.byteLength,
      });
      expect(toString).not.toHaveBeenCalled();
    } finally {
      toString.mockRestore();
    }
  });
});
