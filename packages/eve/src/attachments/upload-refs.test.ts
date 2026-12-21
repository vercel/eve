import { describe, expect, it } from "vitest";

import { getKnownByteLength, isUnresolvedFileData, readFileData } from "#attachments/data.js";
import { describeFilePart } from "#attachments/file-part.js";
import {
  createUploadRef,
  hasUploadRefScheme,
  isValidUploadId,
  parseUploadRef,
  uploadStreamNamespace,
} from "#attachments/upload-refs.js";
import { validateSessionHistory } from "#internal/session-history.js";
import { InvalidSessionHistoryError } from "#shared/session-history.js";

const UPLOAD_ID = crypto.randomUUID();
const UPLOAD_REF = `eve-upload:${UPLOAD_ID}`;

describe("isValidUploadId", () => {
  it("accepts the lowercase UUIDs eve mints for uploads", () => {
    expect(isValidUploadId(crypto.randomUUID())).toBe(true);
  });

  it.each([
    ["an uppercase UUID", crypto.randomUUID().toUpperCase()],
    ["a UUID padded with whitespace", ` ${crypto.randomUUID()} `],
    ["a UUID with a path traversal suffix", `${crypto.randomUUID()}/../../etc/passwd`],
    ["a UUID with query parameters", `${crypto.randomUUID()}?filename=report.pdf`],
    ["a UUID with a trailing newline", `${crypto.randomUUID()}\n`],
    ["a non-UUID identifier", "not-a-uuid"],
    ["an empty identifier", ""],
  ])("rejects %s", (_label, value) => {
    expect(isValidUploadId(value)).toBe(false);
  });
});

describe("createUploadRef", () => {
  it("builds a reference that parses back to its id", () => {
    expect(createUploadRef(UPLOAD_ID)).toBe(UPLOAD_REF);
    expect(parseUploadRef(createUploadRef(UPLOAD_ID))).toBe(UPLOAD_ID);
  });

  it.each([
    ["an uppercase id", UPLOAD_ID.toUpperCase()],
    ["an id with a path traversal suffix", `${UPLOAD_ID}/../../etc/passwd`],
    ["an empty id", ""],
  ])("refuses to reference %s", (_label, id) => {
    expect(() => createUploadRef(id)).toThrow(RangeError);
  });
});

describe("hasUploadRefScheme", () => {
  it("recognizes the scheme despite case or leading whitespace", () => {
    expect(hasUploadRefScheme(UPLOAD_REF)).toBe(true);
    expect(hasUploadRefScheme(`EVE-UPLOAD:${UPLOAD_ID}`)).toBe(true);
    expect(hasUploadRefScheme(`  ${UPLOAD_REF}`)).toBe(true);
    expect(hasUploadRefScheme("eve-upload:not-a-uuid")).toBe(true);
  });

  it.each([
    ["another framework scheme", "eve-sandbox:?path=/a&size=1&type=application/pdf"],
    ["a serialized url scheme", "eve-url:https://example.com/a.png"],
    ["a chat sdk file scheme", "chat-sdk-file:?p=placeholder"],
    ["an http url", "https://example.com/a.png"],
    ["a base64 payload", "aGVsbG8="],
    ["a number", 42],
    ["null", null],
    ["an object", { type: "file" }],
  ])("does not treat %s as an upload reference", (_label, value) => {
    expect(hasUploadRefScheme(value)).toBe(false);
  });
});

describe("parseUploadRef", () => {
  it("returns the id of a canonical reference", () => {
    expect(parseUploadRef(UPLOAD_REF)).toBe(UPLOAD_ID);
  });

  it.each([
    ["an uppercase scheme", `EVE-UPLOAD:${UPLOAD_ID}`],
    ["a whitespace-prefixed reference", ` ${UPLOAD_REF}`],
    ["a reference with query parameters", `eve-upload:${UPLOAD_ID}?filename=report.pdf`],
    ["a reference with a path traversal suffix", `eve-upload:${UPLOAD_ID}/../escape`],
    ["an empty id", "eve-upload:"],
    ["a non-UUID id", "eve-upload:not-a-uuid"],
    ["an http url", "https://example.com/a.png"],
    ["a number", 42],
    ["null", null],
  ])("returns undefined for %s", (_label, value) => {
    expect(parseUploadRef(value)).toBeUndefined();
  });
});

describe("uploadStreamNamespace", () => {
  it("namespaces an upload's stream by its id", () => {
    expect(uploadStreamNamespace(UPLOAD_ID)).toBe(`eve.upload.${UPLOAD_ID}`);
  });

  it("refuses to namespace anything that is not a lowercase UUID", () => {
    expect(() => uploadStreamNamespace(`eve.upload.${UPLOAD_ID}`)).toThrow(RangeError);
    expect(() => uploadStreamNamespace(`${UPLOAD_ID}:other`)).toThrow(RangeError);
  });
});

describe("describeFilePart", () => {
  it("describes a session upload reference as unavailable instead of a URL", () => {
    const part = describeFilePart(UPLOAD_REF, "application/pdf", "report.pdf");

    expect(part).toEqual({
      filename: "report.pdf",
      mediaType: "application/pdf",
      unavailable: true,
    });
    expect(part.url).toBeUndefined();
    expect(
      describeFilePart({ type: "url", url: UPLOAD_REF }, "application/pdf", "report.pdf"),
    ).toEqual({
      filename: "report.pdf",
      mediaType: "application/pdf",
      unavailable: true,
    });
  });
});

describe("readFileData", () => {
  it("reads a session upload reference as unreadable instead of a link or base64 bytes", () => {
    expect(readFileData(UPLOAD_REF)).toEqual({ kind: "unreadable" });
  });
});

describe("isUnresolvedFileData", () => {
  it("treats a session upload reference as unresolved data with no known byte length", () => {
    expect(isUnresolvedFileData(UPLOAD_REF)).toBe(true);
    expect(getKnownByteLength(UPLOAD_REF)).toBeNull();
  });
});

describe("validateSessionHistory", () => {
  it.each([
    ["a string", UPLOAD_REF],
    ["a URL", new URL(UPLOAD_REF)],
  ])("rejects %s session upload reference in a user history file part", (_label, data) => {
    const history = [
      {
        parts: [{ data, filename: "report.pdf", mediaType: "application/pdf", type: "file" }],
        role: "user",
      },
    ];

    expect(() => validateSessionHistory(history)).toThrow(InvalidSessionHistoryError);
    expect(() => validateSessionHistory(history)).toThrow(
      "history[0].parts[0].data must not use a session upload ref.",
    );
  });
});
